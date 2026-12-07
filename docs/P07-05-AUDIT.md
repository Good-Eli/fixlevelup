# P07-05 — журнал аудита готовности документации к коду

**Итог: документация P07-05 принята владельцем 03.12.2026; реализация `05a`/`05b` принята владельцем 04.12.2026 в изолированной композиции `T`** (спецификация 05 редакции 0.5 и контракт 05 редакции 0.7, решения D77–D87, D93–D99; локальный коммит удерживается по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md) до разделения общих файлов с непринятым `P07-06`). История аудитов и приёмки — в §1–§16. Журнал проходов ниже сохраняется как история.

Объект аудита: [спецификация 05](P07-05-SPEC.md) и [контракт 05](P07-05-CONTRACT.md). Сверка выполнялась с кодом рабочей ревизии от 03.12.2026: очередь outbox, `effects.ts`, миграции 025–035, каталог профиля P07.

## 1. Раунд 1 — проверка вердикта независимого аудитора (03.12.2026)

Вердикт аудитора: «P07-05 не готов к коду; первым можно открыть 05a после уточнения протокола доставки». Вердикт подтверждён. В документах редакций SPEC 0.2 и CONTRACT 0.1 найдено:

| № | Замечание | Подтверждено | Исправление |
|---|---|---|---|
| A1 | Ключ доставки: в SPEC он `event × identity × purpose`, в алгоритме — `correlation_id × attempt_kind`, в DDL включает `endpoint_id`. При смене аккаунта возможна вторая основная попытка | да | D77; ключ `(source_id, recipient_identity_id, purpose, attempt_kind)`, ключ сверки того же состава ([контракт §3.3, §6.1](P07-05-CONTRACT.md#33-выбор-аккаунта-основной-попытки-d77)) |
| A2 | Транзакция завершения: контракт требует писать исход вместе с `complete`, но worker сам вызывает `complete`, а `OutboxStore` открывает для этого свою транзакцию | да | `OutboxStore.withLease`, результат обработчика `'SETTLED'` ([§4.2](P07-05-CONTRACT.md#42-требования-к-обработчику)) |
| A3 | Попытка остаётся `in_flight`/`PENDING`, если захваты исчерпаны: `claim` ставит `FAILED` без обработчика | да | Уборка `settleExhaustedAttempts` ([§4.3](P07-05-CONTRACT.md#43-уборка-после-исчерпания-захватов)) |
| A4 | Внешний ID при `UNKNOWN`: интерфейс сверки его допускает, DDL запрещает. Кроме того, `SENT` после сверки невыразим: `DeliveryStatus` не содержит ID | да | CHECK `notification_attempts_external_check`, `settled_by='RECONCILE'` ([§4.4](P07-05-CONTRACT.md#44-сверка-неизвестного-исхода)) |
| A5 | Источник статуса: текущая карточка может показать статус другого перехода | да | Чтение `request_command_receipts` на версии события и предыдущей версии ([§3.7](P07-05-CONTRACT.md#37-какие-события-уведомляют-и-откуда-берётся-статус)) |
| A6 | Opt-in хранится в маршруте с `DEFAULT false`, неясно наследование и поведение после Г3 | да | D78/D79: профиль номера, предикат «подтверждён для текущего номера» ([§3.4–3.5](P07-05-CONTRACT.md#34-право-связи)) |
| A7 | Миграция 038 не обновляет профиль P07 | да | [§6.3](P07-05-CONTRACT.md#63-физический-профиль-p07) |
| A8 | 05b: не определены маршрутизация, полномочия, критерий закрытия, лимиты, источник разрешения на звонок и обязательность заявки | да | D81–D86 ([§5.3–5.4](P07-05-CONTRACT.md#53-обратный-звонок)) |
| A9 | Аудитор: «веб- и телефонные маршруты ждут P07-03» | устарело | P07-03 принят 03.12.2026. Маршрут всех трёх источников — `request_channel_origins` ([§3.1](P07-05-CONTRACT.md#31-источник-маршрута)) |

Дополнительно найдено при сверке с кодом:

| № | Замечание | Исправление |
|---|---|---|
| B1 | DDL выдавал табличные `GRANT SELECT, INSERT`, хотя правило проекта требует колоночных прав (ядро §12.1) | Колоночные права для всех новых таблиц ([§6](P07-05-CONTRACT.md#6-ddl)) |
| B2 | Порядок миграции 038 относительно 036/037 при старте 05a раньше 04 не определён | Префиксы `20261205000100`/`20261205000200`, правка ядра §12 |
| B3 | Отдельная таблица маршрута дублировала `request_channel_origins` и вводила `route_version`, не связанную ни с одним событием | Таблица исключена |
| B4 | Не описан способ ответа менеджера на общее обращение без заявки | D87 ([§5.5](P07-05-CONTRACT.md#55-доставка-ответов-менеджера-и-групповые-копии)) |
| B5 | Событие, установившее маршрут, не определено. Backlog после привязки мог уведомить о старых переходах | `v_route` ([§3.2](P07-05-CONTRACT.md#32-событие-установившее-маршрут)) |

Решения владельца получены через интервью 03.12.2026 и записаны как D77–D87 в [DECISIONS](DECISIONS.md#p07-05--решения-владельца-d77d87-от-03122026). SPEC переведена в редакцию 0.3, контракт — в 0.2.

## 2. Раунд 2 — независимый повторный аудит (03.12.2026)

Вердикт: 05a — FAIL (4 MUST), 05b — FAIL (5 MUST). Все находки устранены в контракте ред. 0.3 и спецификации ред. 0.4. Продуктовые вопросы решены владельцем: D93–D97.

| № | Находка | Исправление |
|---|---|---|
| M1 | Условие «подтверждён для текущего номера» опиралось на `bound_at`, который меняется с каждой новой версией привязки при смене согласия | Предикат по доказательству этого endpoint с digest открытого периода ([§3.4](P07-05-CONTRACT.md#34-право-связи)); условие D80 без `bound_at` |
| M2 | Режим `ALLOWED` читался из исторической `origin.binding_id` | Читается текущая версия привязки пары «endpoint — идентичность» (§3.4, §4.5) |
| M3 | Правило устаревшего `STATUS_CHANGED` не определяло судьбу уже созданной попытки | Правило применяется только до `INSERT` (§3.7) |
| M4 | Для D80 не были описаны операции, точка вызова, `STALE` и расход доказательства | Команды, точка вызова, ленивое устаревание; доказательство не расходуется (§3.6) |
| M5 | Несколько копий на одну строку outbox | Одна строка outbox на копию `P07_NOTIFICATION_COPY` (§5.5) |
| M6 | Тело сообщения в `request_payload_cells` конфликтовало с ревизиями заявки | Таблица `request_message_payloads` (§5.1, §6.2) |
| M7 | Собственный advisory-lock 05b вне порядка P07-04 §3.4 | Единый порядок (§4.6), D93 |
| M8 | Не определено согласие для ответа на обращение и копий, копии `STAFF_MESSAGE` | §5.5, D96 |
| M9 | Обезличивание append-only таблиц не определено | Шлюз реальных данных, владелец — срез хранения ПД (§5.2, план) |
| S1 | Потеря уведомления до создания попытки невидима | Шаг 2 уборки создаёт попытку `QUEUE_EXHAUSTED` (§4.3) |
| S2 | Смена редакции документа останавливала бы уведомления | Проверка только отсутствия `REVOKED` (§0, §3.4) |
| S3 | 036/037 в рабочем дереве | D93: 05a после приёмки кода 04 |
| S4 | `P07_MEMBERSHIP_REMOVED_NOTICE` не обрабатывался | D94, §5.5 |
| S5 | Противоречия с контрактом адаптеров (`TEMPORARY`, ID при `UNKNOWN`) | Правка [контракта адаптеров §2](P07-ADAPTER-CONTRACT.md#2-разделённые-интерфейсы-адаптера) |
| S6 | Не указано, откуда берутся поля `SendRoute` и как выбирается адаптер | §3.3 |
| S7 | Смена аккаунта после `RETRY` давала `REVOKED` | Перевыбор аккаунта до `in_flight` (§3.3, guard) |
| S8 | Версия отсутствующей настройки | §3.5 |
| S9 | Нет открытого периода | §3.4 |
| S10 | Права чтения и записи переписки; битые ссылки на P07-04 | §5.1, D97 |
| S11 | Источники ключа и аудита задачи; повтор отзыва | §5.1.1, §5.3 |
| S12 | Строки outbox 05b в `R` | §2: маршруты 05 только в `T` |
| S13 | «На номер» против идентичности | D95 |
| NIT | `BEGIN/COMMIT`, `digest_key_id`, ключ проекции §3.9, guard вопросов, `connection_id`, рендер до `in_flight`, отсечка backlog, пул уборки, файлы карточки, имена тестов, `db:test-constraints`, `errors.ts:3-19` | Исправлены |

Межсрезовые зависимости: настройку максимума звонков (D95) добавит P07-06 06a. Документ P07-06 в момент аудита редактировался параллельно, поэтому эта правка вынесена в план и в §9 контракта 05.


## 3. Раунд 3 — независимый аудит (03.12.2026)

Вердикт: 05a — FAIL (4 `MUST`, 3 `SHOULD`), 05b — FAIL (2 `MUST`, 3 `SHOULD`). Продуктовые решения не требуются. Все находки устранены в контракте ред. 0.4 и смежных документах.

| № | Уровень | Находка | Исправление |
|---|---|---|---|
| R3-M1 | MUST (05a) | `endpoint_number_prompts.last_shown_at` `NOT NULL DEFAULT clock_timestamp()` подавлял первый показ вопроса D80 на 24 часа | `last_shown_at` сделана nullable (`DEFAULT NULL`); показ при `IS NULL` или старше 24 ч ([§3.6](P07-05-CONTRACT.md#36-вопрос-об-актуальности-номера-в-другом-боте-d80), [§6](P07-05-CONTRACT.md#6-ddl)) |
| R3-M2 | MUST (05a) | Дыры в D80: `DISMISSED → STALE` запрещён guard'ом, `CONFIRMED` из `DISMISSED` не проверял открытый период и активную привязку, `CONSENT_CHANGED` ломал вопрос по `binding_id`, `ConfirmNumberPrompt` принимал `proofId` вместо `P07ChannelProof` и мог вызвать Г3 после шага 5 | Ленивое устаревание для `OPEN`/`DISMISSED` по открытому периоду и любой `ACTIVE`-привязке `(E, I)`; частичный индекс `WHERE state <> 'STALE'`; вход `P07ChannelProof`; при другом номере `OPEN → DISMISSED` и Г3 в раздельных транзакциях; guard проверяет период и активную привязку ([§3.6](P07-05-CONTRACT.md#36-вопрос-об-актуальности-номера-в-другом-боте-d80), [§6](P07-05-CONTRACT.md#6-ddl)) |
| R3-M3 | MUST (05a) | Шаг 2 уборки: зацикливание на `LIMIT 50` при пропуске, падение `P07_NOTIFICATION_RESERVE` в guard, батчевая инверсия блокировок и неверный владелец `OutboxStore` | Уборка вынесена в `apps/api/src/notifications/sweeper.ts` на `maintenancePool` только в `T`; по одной строке в транзакции по §4.6; добавлена append-only `notification_outbox_skips`; `P07_NOTIFICATION_RESERVE` исключён из шага 2 ([§4.3](P07-05-CONTRACT.md#43-уборка-после-исчерпания-захватов)) |
| R3-M4 | MUST (05a) | `notification_attempts_guard`: падение резерва после `NO_ENDPOINT`, пропуск прямой вставки `SENT`/`UNKNOWN` и резерва на групповую копию | Строгие условия на `INSERT`; проверка `connection_id` и `binding.identity_id` при `endpoint_id IS NOT NULL`; для `RESERVE` fallback на `origin.provider` и запрет копий при `request_id IS NOT NULL` ([§6](P07-05-CONTRACT.md#6-ddl)) |
| R3-M5 | MUST (05b) | Биимпликации с `AND` в `CHECK` `callback_requests`, возможность перехватить и закрыть чужую `ASSIGNED`-задачу в одном `UPDATE`, отсутствие проверок `INSERT` | Переписаны CHECK-и; `assignee_check` закрыт для `CLOSED`; guard фиксирует неизменяемость `assignee_staff_id`/`assigned_at` при `ASSIGNED → CLOSED` и проверяет `INSERT` ([§6.2](P07-05-CONTRACT.md#62-миграция-039)) |
| R3-M6 | MUST (05b) | Коллизия `idempotency_key` между заявками в `callback_requests_idempotency_key` для `REQUEST_INQUIRY` | Для `REQUEST_INQUIRY` от сообщения в `callback_requests.idempotency_key` пишется `request_messages.id` ([§5.1.1](P07-05-CONTRACT.md#511-связь-сообщения-с-задачей-d64)) |
| R3-S1 | SHOULD | Истечение lease внутри `work(client)` в `withLease` | Явно зафиксирован `ROLLBACK` и `{ owned: false }` при `rowCount !== 1` ([§4.2](P07-05-CONTRACT.md#42-требования-к-обработчику)) |
| R3-S2 | SHOULD | Отсутствие `REVOKE ALL ON FUNCTION`, `setting_version` в `GRANT INSERT`, явной ссылки на `p07_read_identity_phone_cell` | Добавлены `REVOKE ALL ON FUNCTION` в 038/039, `setting_version` в `GRANT INSERT`, ссылка на `p07_read_identity_phone_cell(uuid)` ([§3.6](P07-05-CONTRACT.md#36-вопрос-об-актуальности-номера-в-другом-боте-d80), [§6](P07-05-CONTRACT.md#6-ddl)) |
| R3-S3 | SHOULD | Неточная формула ротации digest-ключа в §3.4 и двойной `UPDATE` в guard | Уточнено сравнение в рамках действующего `digest_key_id`; ослаблено до `OLD.state='PENDING' AND OLD.in_flight=false` ([§3.4](P07-05-CONTRACT.md#34-право-связи), [§6](P07-05-CONTRACT.md#6-ddl)) |
| R3-S4 | SHOULD | Порт расшифровки `payloadDecryptor` для 05b | Добавлен в регистрацию worker для `T` ([§4.2](P07-05-CONTRACT.md#42-требования-к-обработчику)) |
| R3-S5 | SHOULD | Крипто-CHECK, guard/deferred для `inquiry_payloads`; предложение `UNIQUE(message_id)` в `request_message_tasks` | Крипто-CHECK и guard/deferred-триггер добавлены ([§6.2](P07-05-CONTRACT.md#62-миграция-039)); предложение `UNIQUE(message_id)` отклонено, так как противоречит D64 (повторное открытие задачи для того же сообщения после закрытия прежней) |
| R3-S6 | SHOULD | Недостающие строки в §4.6, исход `INQUIRY_REPLY` в `ReadContactTask`, `requestHandle` в `RequestCallback` | Дополнены §4.6, `ReadContactTask` (§5.4) и `RequestCallback` (§5.3) |
| R3-S7 | SHOULD | Устаревшая строка `P07-05, Q18/Q20` в `P07-PLAN.md` | Обновлена ([план](P07-PLAN.md)) |
| R3-NIT | NIT | Ссылки на `workflow/registry.ts`, заголовок §0, `QUOTA` про настраиваемый лимит `L`, `P07-ADAPTER-CONTRACT.md:171` | Исправлены |

## 4. Раунд 4 — контрольный независимый аудит (03.12.2026)

Вердикт: **05a — PASS**, **05b — PASS**. Продуктовых решений не требуется.

Проверено закрытие всех находок раунда 3 (`R3-M1..M6`, `R3-S1..S7`, `R3-NIT`), корректность DDL `038`/`039`, колоночные `GRANT` и `REVOKE ALL ON FUNCTION`, составные FK на уникальные ключи `032`/`033`, а также монотонность блокировок §4.6 относительно `P07-04 §3.4` (`036`/`037`). Единственный NIT (`docs/P07-PLAN.md:21` — ссылка на редакцию контракта `0.3` вместо `0.4`) исправлен.

**Итог:** документация [P07-05-SPEC.md](P07-05-SPEC.md) (ред. 0.4) и [P07-05-CONTRACT.md](P07-05-CONTRACT.md) (ред. 0.4) готова к написанию кода срезов `05a` и `05b` в изолированной композиции `T` (синтетический транспорт и синтетические шаблоны; `Q18-2`/`Q18-3` и live-адаптеры относятся к шлюзу реальной отправки). Старт реализации `05a` — после приёмки кода `P07-04` (D93) и отдельного указания владельца.

## 5. Внешний независимый аудит ред. 0.4 и исправления (03.12.2026)

Внешний аудитор выявил 8 противоречий (4 в `05a`, 4 в `05b`). Все 8 подтверждены сверкой с кодом, миграцией `036`, `P07-04-CONTRACT.md` и `API.md`. По двум продуктовым развилкам приняты решения владельца **D98** и **D99** ([DECISIONS](DECISIONS.md#уточнения-d98d99-от-03122026)); контракт переведён в редакцию `0.5`, спецификация — в `0.5`.

| № | Срез | Замечание | Исправление |
|---|---|---|---|
| E1 | 05a | Истёкший lease допускает позднюю отправку при `withLease(KEEP)`, сверка может разрешить резерв слишком рано | Финальная проверка `leaseRemainingMs > minRemainingMs` в `withLease(KEEP)` с `ROLLBACK` и `{ owned: false }`, локальный дедлайн `sendDeadlineMs` и `sendSignal`, отложенный старт сверки `next_attempt_at >= clock_timestamp() + reconcileDelayMs` (`reconcileDelayMs >= leaseMs + sendTimeoutMs`) ([§4.2](P07-05-CONTRACT.md#42-требования-к-обработчику), [§4.4](P07-05-CONTRACT.md#44-сверка-неизвестного-исхода)) |
| E2 | 05a | Фаза A пропускала `p07_identity_lock_key` (P07-04 §3.4), не была прописана повторная проверка `origin.consent_id` в фазе A резерва | Добавлен шаг 5 `p07_identity_lock_key(recipientIdentityId)` в фазе A/уборке; прописана повторная проверка `origin.consent_id` в фазе A резерва с аудитом `P07_NOTIFICATION_RESERVE_CANCELLED` ([§4.5](P07-05-CONTRACT.md#45-резерв), [§4.6](P07-05-CONTRACT.md#46-блокировки)) |
| E3 | 05a | При двух мессенджерах отказ/отвязка основного снижали `available < 2` и блокировали резерв | **D98**: порог `>= 2` действует только для включения галочки в профиле; при отправке резерва достаточно `reserve_opt_in = true` и хотя бы одного кандидата с правом связи в другом `provider` ([§3.5](P07-05-CONTRACT.md#35-галочка-резерва-в-профиле-номера-d78-d79), [§4.5](P07-05-CONTRACT.md#45-резерв)) |
| E4 | 05a | Проекция недоставки могла сначала фильтровать `FAILED`/`UNKNOWN`, скрывая успешный резерв | Двухшаговый запрос: сначала выбор итоговой попытки среди всех состояний (`DISTINCT ON`), затем фильтр `state IN ('FAILED','UNKNOWN')`; то же в `ReadContactTask` ([§3.9](P07-05-CONTRACT.md#39-недоставка-видна-менеджеру), [§5.4](P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86)) |
| E5 | 05b | `ReadCallbackNumber` ссылался на `call_number_period_id` вместо аргумента `identity_id` функции `p07_read_identity_phone_cell` (`036:1141`) | Закреплён вызов `p07_read_identity_phone_cell(task.identity_id)` под блокировками §4.6 со сверкой `row.id === task.call_number_period_id` до расшифровки (то же в `evaluateNumberPrompt` §3.6) ([§5.4](P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86)) |
| E6 | 05b | Повторное открытие задачи из прежнего сообщения по D64 упиралось в `callback_requests_idempotency_key` | **D99**: в 05b отдельная команда переоткрытия не вводится (новое сообщение создаёт новую задачу), структура `request_message_tasks` сохраняется на будущее ([§5.1.1](P07-05-CONTRACT.md#511-связь-сообщения-с-задачей-d64-уточнено-d99)) |
| E7 | 05b | Расхождение клиентской границы переписки между P07-04, P07-05 и `API.md` | Явно зафиксированы `ListClientMessages{ requestHandle }` и `SendClientMessage{ requestHandle, ifMatch, text, idempotencyKey }` через `authorizeClientRead`/`authorizeClientCommand` (`404` / `403` / `412`), синхронизирован [API.md](API.md) ([§5.1](P07-05-CONTRACT.md#51-переписка-по-заявке)) |
| E8 | 05b | Истечение `membership_notices` через `membership_notices_expire` между фазой A и фазой C/уборкой падало на `membership_notices_terminal_guard` | Условный `UPDATE … WHERE id = $1 AND state = 'PENDING'` после `FOR UPDATE`; при уже закрытой записи `UPDATE` пропускается, исход остаётся в `notification_attempts`, пишется аудит `P07_MEMBERSHIP_NOTICE_ALREADY_CLOSED` ([§4.3](P07-05-CONTRACT.md#43-уборка-после-исчерпания-захватов), [§5.5](P07-05-CONTRACT.md#55-доставка-ответов-менеджера-групповые-копии-и-уведомление-об-удалении)) |

## 6. Раунд 5 — контрольный независимый аудит ред. 0.5 (03.12.2026)

Вердикт: **P07-05a — PASS**, **P07-05b — PASS**. Находок `MUST`/`SHOULD`/`NIT` нет. Все 8 замечаний внешнего аудитора (`E1–E8`) закрыты и проверены против кода (`outbox-store.ts`, `outbox-worker.ts`), миграции `036`, `P07-04-CONTRACT.md` и `API.md`.

## 7. Внешний независимый аудит ред. 0.5 и исправления (03.12.2026)

Повторный внешний аудит подтвердил закрытие 5 из 8 прежних замечаний и выявил 3 оставшихся технических пробела (`E1`, `E7`, `E8`) плюс 2 уточнения для приёмки `05b`. Все замечания устранены в редакции контракта `0.6`.

| № | Срез | Замечание | Исправление |
|---|---|---|---|
| E1 | 05a | Дробный `rawBudgetMs < sendTimeoutMs` передавался в `AbortSignal.timeout()`, вызывая `ERR_OUT_OF_RANGE` на Node.js 24.22.3 после фиксации `in_flight=true` | `timeoutMs = Math.floor(Math.min(rawBudgetMs, sendTimeoutMs))`; при `timeoutMs < 1` — ветка отмены до отправки со сбросом `in_flight=false`; добавлены кейсы `12.7` мс и `0.4` мс в `p07-outbox-handler.test.ts` ([§4.2](P07-05-CONTRACT.md#42-требования-к-обработчику), [§10](P07-05-CONTRACT.md#10-тесты)) |
| E7 | 05b | `authorizeClientCommand` проверяет `manage_allowed` до `requestHandle`/`accessEpoch` и `messages_visible` (`authorize.ts:706-711`), возвращая `403` вместо `404`; не был указан `428` при отсутствии `If-Match` и чтение по одному `requestHandle` в `API.md` | Закреплено использование `authorizeClientRead` и строгий порядок проверок (`authorizeClientRead` → актуальность `requestHandle`/`accessEpoch` `404` → `messages_visible` `404` → `manage_allowed` `403` → `If-Match` `428`/`412`); добавлен `PRECONDITION_REQUIRED` (428) в §8; синхронизирован [API.md](API.md#L363) ([§5.1](P07-05-CONTRACT.md#51-переписка-по-заявке)) |
| E8 | 05b | При потере lease с `in_flight=true` и последующем срабатывании `membership_notices_expire` ранний выход по `state <> 'PENDING'` оставлял попытку `PENDING` навсегда | В фазе A `P07_MEMBERSHIP_REMOVED_NOTICE` сначала проверяется/восстанавливается существующая попытка (`in_flight=true` → `UNKNOWN`/`RECOVERY`, `in_flight=false` → `FAILED`/`NOTICE_EXPIRED`), и только при отсутствии попытки и закрытом `membership_notices` выполняется ранний выход; добавлен `NOTICE_EXPIRED` в DDL/TS/§3.8 и сценарии в `p07-membership-notice.test.ts` ([§5.5](P07-05-CONTRACT.md#55-доставка-ответов-менеджера-групповые-копии-и-уведомление-об-удалении)) |
| P1 | 05b | Не определён приоритет `409 CONFLICT` и `412 PRECONDITION_FAILED` при конкурентном `TakeContactTask` с одной версией | Закреплён строгий порядок после `FOR UPDATE`: город `404` → состояние/исполнитель (`409`/`403`) → `expectedVersion` (`412`) ([§5.4](P07-05-CONTRACT.md#54-маршрутизация-и-обработка-задач-d82-d86)) |
| P2 | 05b | Отсутствовала явная проверка профиля P07 `READY`/`DRIFTED` для `039` по образцу `038` | Добавлена проверка `039` в §6.3 и тест `p07-profile-039.test.ts` в §10 ([§6.3](P07-05-CONTRACT.md#63-физический-профиль-p07)) |

## 8. Раунд 6 — контрольный независимый аудит ред. 0.6 (03.12.2026)

Вердикт: **P07-05a — PASS**, **P07-05b — PASS**. Находок `MUST`/`SHOULD`/`NIT` нет. Все 5 пунктов повторного внешнего аудита (`E1`, `E7`, `E8`, приоритет `409`/`412` в `TakeContactTask`, проверка профиля `039`) закрыты и сверены с кодом (`authorize.ts`, `card.ts`, `outbox-store.ts`, `outbox-worker.ts`, `p07-profile-catalog.ts`) и миграцией `036`.

## 9. Внешний аудит ред. 0.6 и исправление повтора `SendClientMessage` (03.12.2026)

Внешний аудитор подтвердил закрытие E7 и E8 и указал на единственный оставшийся блокер P07-05b: в `SendClientMessage` сравнение `If-Match !== auth.cardETag` (`412`) стояло раньше проверки идемпотентного повтора по `idempotencyKey`, что делало недостижимым возврат исходных `messageId` и `taskId` при потере ответа и смене версии заявки.

- **Исправление (ред. 0.7):** порядок приведён к P05 (`apps/api/src/requests/intake/service.ts:1393-1406`): после проверки актуального доступа (`404`/`403`) и наличия `If-Match` (`428`) сначала выполняется поиск в `request_messages` по `(request_id, principal, idempotency_key)` и сверка HMAC-отпечатка (`409 IDEMPOTENCY_KEY_REUSED` при несовпадении, возврат исходных `messageId`/`taskId` при совпадении даже после смены версии заявки), и только для новой записи проверяется `If-Match !== auth.cardETag` (`412`); аналогично для `SendStaffMessage`; сценарий закреплён в `p07-messages-replay.test.ts` ([§5.1](P07-05-CONTRACT.md#51-переписка-по-заявке), [§10](P07-05-CONTRACT.md#10-тесты)).

## 10. Раунд 7 — контрольный независимый аудит ред. 0.7 (03.12.2026)

Вердикт: **P07-05a — PASS**, **P07-05b — PASS**. Находок `MUST`/`SHOULD`/`NIT` нет. Порядок повтора `SendClientMessage` и `SendStaffMessage` до проверки версии заявки (`412`), независимость `accessEpoch` от `requests.row_version`, приоритет `404`/`403`/`428`/`409`/`412` и сценарий в `p07-messages-replay.test.ts` подтверждены сверкой с `service.ts`, `effects.ts`, `authorize.ts` и `card.ts`.


## 11. Первичный внутренний аудит реализации кода 05a и 05b (03.12.2026)

Первичный внутренний отчёт фиксировал `PASS` в изолированной композиции `T`; при последующем внешнем zero-trust аудите (раунд 12) этот вердикт не подтвердился (выявлены 10 `MUST`, 1 `PROCESS`, 10 `SHOULD`, 5 `NIT`). Итоговое устранение и повторный независимый аудит отражены в §12–§13.

## 12. Финальный внешний zero-trust аудит кода P07-05 (05a/05b) и устранение 25 технических находок (04.12.2026)

Вердикт внешнего аудита: **P07-05a — FAIL**, **P07-05b — FAIL**, **COMMIT-PROTOCOL / D93 — FAIL** (`10 MUST`, `1 PROCESS`, `10 SHOULD`, `5 NIT`).

Все **25 технических находок** (`MUST-01..10`, `SHOULD-01..10`, `NIT-01..05`) исправлены и покрыты регрессионными проверками:
- **`MUST-01`**: `evaluateOwnerGroupBasis` в `routing.ts` (`selectGroupCopyRecipients`), `handler.ts` (`handleGroupCopyPhaseA`) и `sweeper.ts` (`P07_NOTIFICATION_COPY`); сверка A3 `request_contact_attestations` / `request_phone_link_challenges` с `requests.current_contact_revision_id` в `loadRequestOriginAndVRoute` и перечитывание под блокировками в `handler.ts`.
- **`MUST-02` / `NIT-04b`**: `readStaffUndeliveredNotifications` в `apps/api/src/requests/card/notifications.ts` (UUID, `authorizeCity`, `hasCityGrant('requests.read')`, `resolveStaffBasis` + `MANUAL` `openRegistry`, `staff.recheck()`, без `recipientIdentityId`, сортировка `, id DESC`), подключение в `card/store.ts` (`readCard`) и `intake/service.ts`.
- **`MUST-03`**: проверки `restore_unresolved_scopes` (`BINDING`, `CONSENT`, `NUMBER`, `MEMBERSHIP`, `SETTINGS`) и `RevocationRuntimeGate` (`gate.assertRuntimeReady`) во всех точках `notifications/*` (`ports.ts`, `routing.ts`, `handler.ts`, `sweeper.ts`, `settings.ts`, `number-prompts.ts`) и `contact-tasks/tasks.ts`.
- **`MUST-04`**: строгий глобальный порядок блокировок §4.6 / P07-04 §3.4 — шаг 4 (`phone_identity_numbers FOR SHARE` до `endpoint_bindings FOR SHARE`) в `locks.ts`; `gatherIdentityScope` + `lockScopeStep3To8` (шаг 5 до шага 8); `settings.ts` (шаг 1 → 3 → 4 → 5 с ретраем `ConnectionSetExpandedError`); `number-prompts.ts` (перечитывание под шагами 3–5); `tasks.ts` (`lockChannelBindingUnderOrder` и `requestCallback` `prelocked` со сверкой `readerHint`/эпох).
- **`MUST-05`**: `P07_NOTIFICATION_RECONCILE` в `handler.ts` — ограничение дедлайном lease (`AbortSignal.any`), безопасный `raceWithAbortSignal`, сохранение `PENDING` при остановке воркера (`signal.aborted`), `RETRY`/`COMPLETE` при исключении `queryDelivery`.
- **`MUST-06`**: `handleClientMessagePhaseA` в `handler.ts` при `CONSENT_REVOKED` сохраняет непустой маршрут (через вставку `PENDING` и `UPDATE` в `FAILED`/`PRECHECK` без нарушения `notification_attempts_route_check` `23514` и без `P07_NOTIFICATION_RESERVE`).
- **`MUST-07`**: `number-prompts.ts` — транзакция 2 использует `replaceNumberWithPool`, перечитывает `endpoint_bindings` под блокировками; `qualifyInboundChannelActivity` подключён в `POST /api/v1/client/number-prompts/evaluate` (`client-routes.ts`); удалена мёртвая `touchChannelEndpointAndEvaluatePrompt` из `requests/intake/channel.ts`.
- **`MUST-08`**: сохранение `403 CHANNEL_PROOF_REQUIRED`, `409 CHANNEL_PROOF_STALE`, `409 IDENTITY_CONFLICT` в `packages/p03-contracts/src/p05.ts`, `p05-openapi.mjs` и `sendClientProblem` (`client-routes.ts`).
- **`MUST-09` / `SHOULD-03`**: приоритет `404 → 403 → 428 → 409 → 400` в `contact-tasks/{messages,tasks}.ts` и `client-routes.ts`, обязательный `audit` в `StaffMessagePorts`, `SET CONSTRAINTS ALL IMMEDIATE` в `sendClientMessage`, `sendStaffMessage`, `createGeneralInquiry`.
- **`MUST-10`**: обновлён порог `vitest run p07-` в `.github/workflows/ci.yml` (`590 --total 590 --skipped 0` для срезов `P07-01..P07-05`).
- **`SHOULD-01..10` и `NIT-01..05`**: `SendClientMessage` в `card.ts` требует `messagesVisible`; `number-prompts.ts` возвращает `409 CONFLICT` при конфликте `proof_id` и проверяет `digest_key_id === resolved.keyId`; `listContactTasks` требует `gate` и фильтрует `requestBasisSql(false, true)`; `withdrawContactTask` фильтрует `AND identity_id = $2::uuid`; `decryptMessagePayload` проверяет `expectedRequestId` и `visibility = 'CLIENT' AND author_kind = 'STAFF'`; в `038` (`notification_attempts_guard`) добавлен запрет совпадения провайдера при смене маршрута `RESERVE`, в фазе C `membership_notices FOR UPDATE` идёт до `notification_attempts FOR UPDATE`; `normalizeTimingConfig` ограничивает `leaseMs`; закрытое тело и валидация `requestHandle`/`cityId` в `client-routes.ts` (включая `SendClientMessage` с сохранением `404 → 403 → 428 → 400`); 4 индекса, связи и составные уникальные ключи в `prisma/schema.prisma`; актуализация `INDEX.md`/`ROADMAP.md`/`README.md`/`SUBTASKS.md`/`P07-05-CONTRACT.md`; перечитывание `loadRequestOriginAndVRoute` под блокировками; поштучный `try/catch` в `sweeper.ts`; нормализация LF (`git diff --check` чист).

## 13. Повторный независимый zero-trust аудит после исправлений (04.12.2026)

- **Технический вердикт в изолированной композиции `T`**: **P07-05a — PASS**, **P07-05b — PASS** (**0 MUST, 0 SHOULD, 0 NIT**).
- **Процессный блокер `PROCESS-01` (готовность к локальному коммиту / `COMMIT-PROTOCOL`)**: сохраняется до разделения смешанного рабочего дерева (`P07-04` + `P07-05` + `P07-06`) по отдельному указанию владельца.

## 14. Внешний аудит раунда 2 (04.12.2026) — устранение `4 MUST, 6 SHOULD, 2 NIT`

Второй внешний аудит подтвердил закрытие 20 из 25 находок и выявил `4 MUST`, `1 PROCESS`, `6 SHOULD`, `2 NIT`. Все технические находки устранены:
- **`MUST-R2-01` / `MUST-R2-04`**: актуальные `P07_HEAD`/`P07_PINS`/`P07_HISTORY_MANIFEST_DIGEST` в `p07-profile-catalog.ts`, чистое исключение `src/channels` в `tsconfig.build.json` / `build-release.mjs` (`p05-release-composition.test.ts` зелёный), чистый `pnpm --filter @fixlevelup/api run build` и точный порог `ci.yml:387`.
- **`MUST-R2-02`**: в `authorize.ts` добавлена опция `ignoreMaintenance` для `evaluateOwnerGroupBasis`; в `handleInitialRequestPhaseA` и `handleClientMessagePhaseA` проверка `CHANNEL_MAINTENANCE` вынесена до вставки `PENDING`-попытки и запуска групповых копий; в `handleGroupCopyPhaseA`, `selectGroupCopyRecipients` и `sweeper.ts` передаётся `{ ignoreMaintenance: true }`, поэтому пауза бота владельца не теряет копии.
- **`MUST-R2-03`**: в `sendClientMessage`, `sendStaffMessage`, `createGeneralInquiry`, `requestCallback`, `setReserveNotifications` и `client-routes.ts` (`tryReadJsonObject` + `invalidBody`) выдержан строгий приоритет `503 -> 404/403 -> 428 -> 409 (replay) -> 412 -> 400`.
- **`SHOULD-R2-01..06` и `NIT-R2-01..02`**: идемпотентный replay `confirmNumberPrompt` (ветка Г3) до `lazilyExpireStalePrompts`; `gate: RevocationRuntimeGate` в `StaffMessagePorts` и проверка `restore_unresolved_scopes('CONSENT')` в `channelBasisSql`; проверка UUID в `service.readStaffUndeliveredNotifications` и `checkedReceipt` в `notifications.ts`; `SendClientMessage` в `allowedCommands` для `CLOSED`/`CANCELLED` и валидация `state` в `listContactTasks`; перепроверка `gatherIdentityScope` после шага 5 в `handler.ts` (`lockScopeStep3To8`) и `sweeper.ts`; синхронизация статусов в документах; `loadRequestOriginAndVRoute` + `hasLiveOriginConsent` при отсутствии `input.origin` в `selectGroupCopyRecipients`, `lockContinuationEndpoint` в `qualifyInboundChannelActivity` и `, id DESC` в `tasks.ts`.
- **`PROCESS-01`**: в смешанном рабочем дереве код `P07-04`/`P07-05` связан с `channel_connection_controls` из миграции `040` (`P07-06a`), поэтому раздельный коммит без `040` требует отдельного решения владельца.

## 15. Внешний аудит раунда 3 (04.12.2026) — устранение `5 SHOULD, 4 NIT`

По итогам раунда 3 (0 `MUST`, 5 `SHOULD`, 4 `NIT`) устранены все 9 замечаний:
- **`SHOULD-R3-01`**: проверка `UUID_RE` для `:promptId` в `confirmNumberPrompt`/`dismissNumberPrompt` (`number-prompts.ts`, отложенный разбор тела `confirmNumberPrompt` в `client-routes.ts` с сохранением `503 -> 404 -> 409 -> 400`) и проверка UUID для `requestId` в `service.listStaffMessages` (`service.ts`, `404` после `withP05`).
- **`SHOULD-R3-02`**: небросающий разбор JSON/ключей/ETag на `06c`-маршрутах `http.ts` с пробросом `invalidBody` и `preconditionRequired` в `takeContactTask`/`returnContactTask`/`closeContactTask`/`replyToInquiry`/`sendStaffMessage`; в `replyToInquiry` (`tasks.ts`) поиск повтора в `inquiry_replies` вынесен до `invalidBody`/`validateContactText` (`409 IDEMPOTENCY_KEY_REUSED` до `400`).
- **`SHOULD-R3-03`**: перепроверка `postScope` через `gatherIdentityScope` после шага 5 `lockIdentitiesExclusive` в `requestCallback` с `requestHandle` (`tasks.ts`).
- **`SHOULD-R3-04`**: проверка `req.body.byteLength > MAX_CLIENT_BODY_BYTES -> 413 BODY_TOO_LARGE` в буферизованной ветке `tryReadJsonObject` (`client-routes.ts`); перенос `assertUuid` внутрь `runTx` строго после `ports.gate.assertRuntimeReady(client)` в `withdrawContactTask`, `readCallbackNumber` и `readContactTask` (`tasks.ts`).
- **`SHOULD-R3-05` и `NIT-R3-04`**: снято преждевременное «принята владельцем» для документации `P07-06` в `P07-06-AUDIT.md` («готова к приёмке владельцем»); синхронизированы статусы `04` (принят 10/16) и непринятых `05a–06c` (`038`–`042`) в `INDEX.md`, `ROADMAP.md`, `SUBTASKS.md`, `P07-PLAN.md`, `README.md`, `P07-05-SPEC.md` и `P07-05-CONTRACT.md`.
- **`NIT-R3-01`**: `setReserveNotifications` (`settings.ts` + `-1` fallback в `client-routes.ts`) проверяет `412 PRECONDITION_FAILED` на валидной несовпадающей `expectedVersion` до `400 INVALID_REQUEST`.
- **`NIT-R3-02`**: список `EXCLUDED` / `EXCLUDED_DIRECTORIES` в `p05-release-composition.test.ts` синхронизирован с `tsconfig.build.json` / `build-release.mjs` (`channels`, `history`, `notifications`, `contact-tasks`, `files/client-files`, `files/file-restore/p07-client-restore`).
- **`NIT-R3-03`**: `selectGroupCopyRecipients` (`routing.ts`) дополнительно проверяет `hasUnresolvedScope(client, 'SETTINGS', originInfo.identityId)`; `withStableConnectionLocks` (`locks.ts`) выполняет `RELEASE SAVEPOINT` после `ROLLBACK TO SAVEPOINT`.

## 16. Приёмка реализации P07-05 (05a + 05b) — 04.12.2026

- **Вердикт владельца:** реализация срезов **P07-05a** и **P07-05b** (миграции `038` `20261205000100_p07_notifications` и `039` `20261205000200_p07_messages_callback`, `apps/api/src/{notifications,contact-tasks}`, обработчики outbox, проекция CRM и клиентские маршруты) **принята владельцем 04.12.2026** в изолированной композиции `T` после трёх раундов внешнего/независимого zero-trust аудита (`PASS: 0 MUST, 0 SHOULD, 0 NIT`) и закрытия оставшихся косметических замечаний NIT.
- **Прогресс этапа P07:** **12 из 16 срезов (`75%`)** (`01a/b/c`, `02a/b`, `03a/b`, `04a/b/c`, `05a/b`).
- **Границы и коммит:** только изолированная композиция `T` (клиентские адаптеры не подключены, live-приёмка не выполнялась, release `R` маршруты P07 не регистрирует, рабочая БД не мигрировалась, реальных ПД нет). Локальный коммит по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md) не создавался из-за общих отслеживаемых файлов с непринятыми `06a`–`06c` (`040`–`042`) в рабочем дереве (`PROCESS-01`).
