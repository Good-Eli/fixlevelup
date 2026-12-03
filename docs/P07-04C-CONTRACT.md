# P07-04c — приём, обработка и выдача файлов заявок канала

**Редакция 0.5 · 03.12.2026. Статус: к приёмке после второго внешнего и повторного аудитов (решения владельца Q04-15, Q04-16 учтены).**

Черновик контракта среза. Код 04c не начат. Документ фиксирует решения, на которые срез обязан опираться.

**Что изменилось в редакциях 0.4–0.5.** По итогам внешнего и повторного zero-trust аудитов 03.12.2026 и решений владельца **Q04-15** и **Q04-16**: (1) добавлено двухветвевое чтение и открепление ранее загруженных веб-файлов (`F` из `03a`/`03b` через `request_file_client_detachments` без изменения `request_files`); (2) исправлена уборка черновика (§4.1–§4.2) для защиты участника группы `04a`, открытых `Б3.1`, сиротского периода в `decideContinuation` и выделителя версии в `recordReissue`; (3) согласован `ClientProjection.files` (без `name`), 10-шаговый порядок блокировок (§5.1), точный переход `INTAKE_DRAFT → REQUEST_INTAKE` в `channel.ts` и `037` (`§4`), единый 24-часовой срок `intent.created_at + 24h` для догоняющих файлов (`§5.1`, `§8`) и проверка обоих согласий (`origin_consent_id` и `owner_consent_id`/`consent_record_id`) при чтении и между фрагментами потока (`§7`, `§9`); (4) устранён клин `generation`/ACK в `client_file_access_grants` и учтена по-участниковая квота потоков (Q04-16); (5) дополнен DDL `037` (`client_file_quarantine_objects`, `client_file_delete_items`, `request_file_client_detachments`, `client_file_command_results`) и поколоночные `GRANT`.

Основание: [контракт 04 §6.5](P07-04-CONTRACT.md#65-файлы-04b-их-не-читает), [спецификация 04](P07-04-SPEC.md), решение **Q04-10** (02.12.2026, «файлы **до** создания заявки») и **Q04-15 / Q04-16** (03.12.2026).

---

## 1. Назначение и границы

04c даёт клиенту канала то, чего у него нет после 04b: **приложить материалы к заявке и прочитать их обратно**. В 04b поле `files` всегда `null`, передача материалов отвечает `not_ready`, а файловый порт не вызывается вообще ([04 §6.5](P07-04-CONTRACT.md#65-файлы-04b-их-не-читает)).

| Что входит в 04c | Что остаётся за границей |
|---|---|
| Приём материала от клиента канала до и во время создания заявки | Веб-подача через F-сессию — существующий P05, не меняется |
| Карантин, проверки, обработка, публикация | Письменное обращение и доставка — P07-05 |
| Привязка допущенного файла к заявке | Чтение файлов чужих заявок вне группового доступа — не существует |
| Выдача метаданных и байтов с перепроверкой прав | Управление квотами оператором — P07-ADM |
| Квоты, сроки, необратимое удаление для C-владельца | Восстановление файлов после сбоя — существующий P05-контур restore |

**Срез не переписывает P05.** Всё, что делает F-цикл, остаётся как есть; 04c добавляет **параллельную** ветвь для клиента канала и не меняет ни одного существующего объекта.

---

## 2. Почему отдельная C-ветвь, а не расширение F-таблиц

Это главное решение среза, и оно принято по фактам, а не по вкусу.

F-цикл построен на **F-сессии**: `owner_request_session_id` пронизывает его целиком. Расширить его «третьим владельцем» нельзя дёшево:

| Объект | Что мешает | Источник |
|---|---|---|
| `file_upload_intents` | два владельца (`owner_request_session_id`, `owner_staff_id`), ровно один; третий владелец потребует третьего основания согласия | [DDL 014:74-75](../prisma/migrations/20261121000500_file_upload_reservations/migration.sql#L74) |
| `file_upload_attempts` | `owner_request_session_id uuid NOT NULL` — C-строка не вставится | [DDL:12](../prisma/migrations/20261122000100_file_upload_attempts/migration.sql#L12) |
| `file_sanitized_attempts`, `file_quarantine_objects`, `file_publications`, `file_privacy_controls` | достижимы только через `intent_id`, чей владелец — сессия | цепочка наследует блокер |
| Порт авторизации | `requireLiveAnchor(F-сессия)` и `owner_request_session_id` в каждом запросе | [authorization.ts:125-147](../apps/api/src/files/file-lifecycle/authorization.ts#L125) |
| Retention | считает владельца по сессии | [retention.ts:90](../apps/api/src/files/file-privacy/retention.ts#L90) |

**Решение: отдельная ветвь `client_file_*`.** Она не трогает F-таблицы, не требует третьего владельца в существующих CHECK и — что важнее всего — **не меняет `request_files`**, поэтому точная проба схемы P05 остаётся в силе (см. §6).

Плата за это — дублирование цикла. Она принята сознательно: копия из шести таблиц с собственными guard'ами проверяема, а «третий владелец» в F-цикле потребовал бы правки каждого guard'а и каждой пробы P05 одновременно.

---

## 3. Владелец, основание и черновик

**Владелец C-намерения — черновик оформления, а не привязка.** Это первое, что надо исправить относительно прежней редакции: она вешала файлы прямо на пару «идентичность + привязка», и это не работает по четырём причинам сразу.

| Что ломается без черновика | Почему |
|---|---|
| Требование спецификации | [SPEC 04:46](P07-04-SPEC.md#L46) прямо говорит: «временные вложения, привязанные к **сессии оформления**». Привязка — не сессия: она живёт годами и не имеет ни начала, ни конца у конкретной подачи |
| Идемпотентность загрузки | Не сказано, к чему относится повтор запроса. Два разных черновика одного человека неразличимы, и повтор с тем же ключом может попасть в чужой черновик |
| Точность уборки | «24 часа от создания привязки» неверно: человек может начать вторую подачу через месяц по той же привязке, и срок первой давно истёк |
| Отзыв привязки | Отзыв привязки уничтожил бы готовые файлы, к заявке не относящиеся (см. ниже) |

**Черновик — отдельная сущность `client_intake_draft`.** Он создаётся первым вызовом, живёт 24 часа и владеет файлами:

| Компонент | Откуда | Зачем |
|---|---|---|
| `draft_id` | создаётся первым вызовом | к чему относятся файлы и их идемпотентность |
| `identity_id` | `endpoint_bindings.identity_id` действующей привязки | чья квота и чьё согласие |
| `endpoint_id` | действующий endpoint канала | кто именно загружает: у одной идентичности их несколько |
| `binding_id` | конкретная привязка, под которой открыт черновик | живая привязка проверяется на каждом шаге |
| `consent_record_id` | `consent_records` с `purpose='REQUEST_PROCESSING'`, `source='CHANNEL'` | правовое основание обработки |
| `proof_id` | `channel_proofs.id` (зарезервированный в `channel_proof_consumptions` с `consumer_kind = 'INTAKE_DRAFT'`, без `UPDATE` — таблица остаётся строго append-only) | чтобы посторонний вызов (`AcceptInvitation`/Г3/Б3.1) не угнал доказательство открытого черновика, а `submitChannel` с `draftId` не требовал повторного контакта (проверка `INTAKE_DRAFT` добавляется в `channel_proofs_consumption_guard()` миграцией `037` через `CREATE OR REPLACE FUNCTION`) |
| `expires_at` | `created_at + 24 hours` | срок из Q04c-1 |

**Черновик не переживает отзыв привязки.** Если привязка отозвана или заменена, черновик закрывается в состоянии `REVOKED` с причиной `BINDING_REVOKED`, а его файлы подчиняются обычному сроку. Это не ужесточение: основание, на котором файлы приняли, исчезло. При ротации `legal_documents.current_version_id` между `OpenDraft` и `submitChannel` `request_effect_guard` отклоняет старую версию документа и `submitChannel` возвращает `CONSENT_REQUIRED`.

**Основание обязательно и проверяется по точной записи, а не «любым действующим согласием».** Правило то же, что в [04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа): берётся запись, на которую ссылается черновик, и проверяется, что она `GIVEN` и не перекрыта записью с `supersedes_id` = её `id`. Согласие `CROSS_CHANNEL_IDENTITY` основанием обработки **не является** и не заменяет `REQUEST_PROCESSING`: оно разрешает использовать номер, а не обрабатывать содержимое.

**Привязка должна быть живой на момент каждого шага.** Не только при создании черновика: `endpoint_bindings.state='ACTIVE'`, endpoint и connection `ACTIVE` (D41). Иначе отозванная привязка продолжит загружать файлы.

---

## 4. Пред-сабмит: файлы раньше заявки

Решение владельца **Q04-10**: материалы принимаются **до** создания заявки. Это не деталь — оно меняет форму цикла, поэтому разберём точно.

**Что мешает наивному порядку.** `submitChannel` создаёт endpoint, привязку, согласие и заявку внутри одного вызова ([channel.ts:508-551](../apps/api/src/requests/intake/channel.ts#L508)): `decideContinuation` создаёт идентичность и привязку, затем `recordChannelConsent`, затем строку заявки. А guard согласия не примет канальное согласие для endpoint без активной привязки ([026:98-100](../prisma/migrations/20261201000200_p07_channel_consent/migration.sql#L98)). Значит **до** этого вызова нет ни привязки, ни согласия — то есть нет и основания принять файл.

**Выбранный порядок — черновик и три шага.**

1. **Открытие черновика.** Отдельный вызов выполняет ту же подготовку, что `submitChannel` делает сейчас (идентичность, привязка, `REQUEST_PROCESSING`-согласие), **без заявки**, и создаёт `client_intake_draft`. Ответ содержит `draftId` и `expiresAt`.
2. **Загрузка.** Файлы принимаются в `client_file_*` **под `draft_id`** и проходят карантин, проверки и публикацию. Публикация не привязана к заявке: заявки ещё нет.
3. **Создание заявки.** `submitChannel` выполняется как сейчас и в **той же транзакции** привязывает готовые публикации этого черновика к новой заявке (§5).

**Почему подготовка вынесена в отдельный вызов.** Принять файл в той же транзакции, что создаёт заявку, физически можно только после загрузки байтов, а байты приходят отдельными HTTP-запросами. Один вызов этого не покрывает.

**Идемпотентность подготовки — по доказательству номера, а не по новому ключу.** Повторный вызов открытия черновика с тем же доказательством и тем же ключом возвращает **тот же** `draftId`; с другим ключом, но тем же доказательством — новый черновик, привязанный к той же идентичности и привязке. Двух идентичностей по одному доказательству быть не может: их не создаст `decideContinuation`, который ищет существующую привязку прежде чем создавать новую ([channel.ts:538-548](../apps/api/src/requests/intake/channel.ts#L538)).

**Что это меняет в уже принятом `submitChannel`.** Здесь прежняя редакция говорила «ничего», и это было неверно: `submitChannel` обязан **принимать** `draftId` и набор файлов, иначе привязка невозможна. Точный контракт:

| Аспект | Требование |
|---|---|
| Вход | `submitChannel` получает необязательные `draftId` и `attachmentIntentIds: readonly string[]` (не `fileIds`, так как у ещё обрабатывающихся файлов `file_id` в `client_file_publications` может ещё не существовать). Сервер проверяет, что черновик принадлежит этому endpoint и привязке, и сохраняет `selected_intent_ids` при `OPEN → CONSUMED` |
| Отпечаток команды | `channelFingerprintBody` **дополняется** `draftId` и отсортированным списком `attachmentIntentIds` ([channel.ts:453-462](../apps/api/src/requests/intake/channel.ts#L453) сейчас не содержит ни того, ни другого) |
| Однократность | **не `UNIQUE`, а однократный переход под блокировкой** (см. ниже) |
| Точное согласие | привязка файлов проверяет `consent_id` **самого черновика** (при ротации `legal_documents.current_version_id` до подачи — `CONSENT_REQUIRED`), а не «действующее согласие endpoint'а» |
| Повтор с другим черновиком | отклоняется: отпечаток другой, значит это не повтор, а новая команда с тем же ключом → `IDEMPOTENCY_KEY_REUSED` |
| Повтор с тем же черновиком и другим набором файлов | отклоняется по той же причине: набор `attachmentIntentIds` входит в отпечаток |

**Жизненный цикл черновика — четыре состояния, а не два.** Это исправление: прежняя редакция задавала только `OPEN → CONSUMED`, но уборка обязана закрыть **истёкший** черновик, а это другой переход.

| Переход | Условие | Кто выполняет |
|---|---|---|
| `OPEN → CONSUMED` | `submitChannel` под `FOR UPDATE`, `rowCount = 1` | подача |
| `OPEN → EXPIRED` | `expires_at <= clock_timestamp()` | уборка |
| `OPEN → CANCELLED` | клиент отказался от подачи | клиентская команда |
| `OPEN → REVOKED` | привязка черновика отозвана | уборка по §3 |

Обратных переходов нет. `CONSUMED` — единственное состояние, из которого файлы привязываются к заявке; `EXPIRED`/`CANCELLED`/`REVOKED` означают, что непривязанные файлы стираются.

**Гонка уборки с подачей решается предикатом, а не порядком.** Оба перехода — это `UPDATE` с предикатом `state='OPEN'`:

- уборка: `WHERE id=$1 AND state='OPEN' AND expires_at <= clock_timestamp()`;
- подача: `WHERE id=$1 AND state='OPEN' AND expires_at > clock_timestamp()`.

Обе транзакции берут `FOR UPDATE` на строку, поэтому выигрывает ровно одна: либо подача успела до срока, либо уборка закрыла черновик. Проигравшая видит `rowCount = 0` и не делает ничего. Именно поэтому `expires_at` входит **в предикат обоих** переходов: без него уборка и подача могли бы обе увидеть `OPEN`.

**Файлы, догоняющие после `CONSUMED` — у них свой срок, а не срок черновика.** Это место прежняя редакция оставляла противоречивым: она говорила «срок черновика не проверяется, потому что он потреблён», но §4.1 обещает стереть непривязанные публикации по истечении 24 часов, а §5.1 связывает bind с конкурирующим истечением.

Точное поведение:

| Что | Правило |
|---|---|
| Срок | у догоняющей публикации **свой** срок: `intent.created_at + 24h`, зафиксированный в строке намерения при его создании |
| Почему не срок черновика | черновик уже потреблён, и его `expires_at` относится к подаче, а не к обработке конкретного файла |
| Почему не `publication.created_at` | публикации на момент создания намерения ещё нет: она появляется после обработки. `intent.created_at` существует всегда и не зависит от того, успела ли обработка |
| Bind до срока | воркер публикации `publishClientFile` (или отдельная bind-операция для готовых) привязывает к `consumed_by_request_id` **только** если `intent_id = ANY(draft.selected_intent_ids)` |
| Bind после срока | **не привязывается**; публикация стирается планировщиком; клиент видит, что файл не добавлен |
| Отказ по правам | по §5.1: заявка закрыта, привязка отозвана, согласие отозвано, `manage_allowed` выключен |

**Почему срок всё-таки нужен.** Без него «догоняющая» публикация жила бы бесконечно: черновик потреблён, значит `PRESUBMIT_EXPIRED` её не накрывает, а планировщик не знал бы, когда её убирать. Срок в строке намерения — единственное место, где это можно решить однозначно.

```sql
UPDATE foundation.client_intake_draft
   SET consumed_by_request_id = $request_id,
       state = 'CONSUMED',
       consumed_at = clock_timestamp(),
       selected_intent_ids = $selected_intent_ids::uuid[]
 WHERE id = $draft_id AND state = 'OPEN' AND expires_at > clock_timestamp()
```

`rowCount = 1` — единственное доказательство права продолжить; `0` — отказ `NOT_FOUND` (404). Дополнительно:

| Требование | Зачем |
|---|---|
| `SELECT … FOR UPDATE` строки черновика **до** `UPDATE` | два конкурентных `submitChannel` не должны оба увидеть `OPEN` |
| `state` по §4 (четыре состояния) | обратных переходов нет; `UPDATE`-guard запрещает менять `consumed_by_request_id` после `CONSUMED` |
| `CHECK ((state='CONSUMED') = (consumed_by_request_id IS NOT NULL))` | состояние и ссылка не расходятся |
| `UNIQUE(consumed_by_request_id)` остаётся | дополнительный инвариант «одна заявка — один черновик», но он **не** заменяет переход |

**Стык расхода `proof_id` между `OpenDraft` (`INTAKE_DRAFT`) и `submitChannel` (`REQUEST_INTAKE`) в `channel.ts` и миграции `037`.**
Без точного порядка и предиката guard `036` (`channel_proofs_consumption_guard`) упал бы с `23505`, потому что `proof_id` уже записан в `channel_proof_consumptions` с `consumer_kind = 'INTAKE_DRAFT'`. Поэтому в `channel.ts` два режима строго разделены:

1. **Подача без `draftId` (штатный `P07-01` / А2):** `channel.ts` проверяет свежесть `cp.state = 'FRESH' AND cp.valid_until > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM foundation.channel_proof_consumptions cpc WHERE cpc.proof_id = cp.id)`; затем `UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = row.id WHERE id = proofId AND state = 'FRESH'`, а триггер `037` вставляет `('REQUEST_INTAKE', NEW.consumed_by_request_id)` как и раньше.
2. **Подача с `draftId` (`04c`):** после проверки replay по расширенному отпечатку и взятия блокировок по единому 10-шаговому порядку (§5.1: `file_runtime_epochs FOR SHARE` → connection advisory → `channel_endpoints`/`endpoint_bindings FOR SHARE` → `p07_identity_lock_key(draft.identity_id)` → `legal_documents[CROSS_CHANNEL_IDENTITY] FOR SHARE`) `submitChannel` блокирует черновик `SELECT ... FROM foundation.client_intake_draft WHERE id = $draft_id FOR UPDATE`, не запрашивает новое контактное доказательство и проверяет:
   - `draft.state = 'OPEN' AND draft.expires_at > clock_timestamp()`, привязка `draft.binding_id` активна (`state = 'ACTIVE'`) и принадлежит `(draft.endpoint_id, draft.identity_id)`;
   - `draft.consent_id` (`REQUEST_PROCESSING`, `GIVEN`) не перекрыто `REVOKED`, не `UNRESOLVED` в `restore_unresolved_scopes`, а `legal_documents.current_version_id = consent.document_version_id` (при смене версии — `CONSENT_REQUIRED`);
   - `draft.proof_id`: строка `channel_proofs` имеет `state = 'FRESH'` и того же `(connection_id, endpoint_id)`, в `channel_proof_consumptions` существует бронь ровно этого черновика (`proof_id = draft.proof_id AND consumer_kind = 'INTAKE_DRAFT' AND consumer_id = draft.id`), **и** у `draft.identity_id` прямо сейчас открыт период `phone_identity_numbers` (`valid_to IS NULL`, не `UNRESOLVED`) с `number_digest = proof.number_digest` (если после `OpenDraft` номер сменили по Г3 или перевыдали по Б4 — чистый отказ `CHANNEL_PROOF_REQUIRED`, не доходящий до `23514` в `request_effect_guard` `031:143-146`);
   - все элементы `attachmentIntentIds` принадлежат `client_file_intents` с `draft_id = draft.id` и `state <> 'REJECTED'`.
3. **Строгий порядок записи в транзакции `submitChannel(draftId)`:**
   - **Шаг А:** создаются строка `requests` (`row.id`), ревизии агрегата, `request_intake_provenance` и `request_channel_origins` (со ссылками на `draft.proof_id`, `draft.consent_id`, `draft.binding_id`).
   - **Шаг Б (СТРОГО ПЕРВЫМ):** `UPDATE foundation.client_intake_draft SET state = 'CONSUMED', consumed_by_request_id = $request_id, consumed_at = clock_timestamp(), selected_intent_ids = $selected_intent_ids::uuid[] WHERE id = $draft_id AND state = 'OPEN' AND expires_at > clock_timestamp()` (`rowCount = 1`).
   - **Шаг В (СТРОГО ВТОРЫМ):** `UPDATE foundation.channel_proofs SET state = 'CONSUMED', consumed_by_request_id = $request_id WHERE id = $draft_proof_id AND state = 'FRESH'` (`rowCount = 1`).
   - **Шаг Г:** привязка готовых `READY`-публикаций из `selected_intent_ids` в `request_client_files`, запись поискового индекса, `writeEffect` (`CreateRepair`) и `request_call_policies`.

Точный PL/pgSQL в миграции `037`:

```sql
CREATE OR REPLACE FUNCTION foundation.channel_proofs_consumption_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE inserted integer;
BEGIN
    IF NEW.state = 'CONSUMED' AND OLD.state = 'FRESH' THEN
        -- Разрешаем штатный переход INTAKE_DRAFT -> REQUEST_INTAKE для того же черновика
        -- и той же заявки без повторной вставки в append-only channel_proof_consumptions.
        IF EXISTS (
            SELECT 1
              FROM foundation.channel_proof_consumptions c
              JOIN foundation.client_intake_draft d ON d.id = c.consumer_id
             WHERE c.proof_id = NEW.id
               AND c.consumer_kind = 'INTAKE_DRAFT'
               AND d.proof_id = NEW.id
               AND d.endpoint_id = NEW.endpoint_id
               AND d.state = 'CONSUMED'
               AND d.consumed_by_request_id = NEW.consumed_by_request_id
        ) THEN
            RETURN NEW;
        END IF;

        INSERT INTO foundation.channel_proof_consumptions(proof_id, consumer_kind, consumer_id)
        VALUES (NEW.id, 'REQUEST_INTAKE', NEW.consumed_by_request_id)
        ON CONFLICT (proof_id) DO NOTHING;
        GET DIAGNOSTICS inserted = ROW_COUNT;
        IF inserted = 0 THEN
            RAISE EXCEPTION 'proof already consumed by another operation' USING ERRCODE='23505';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION foundation.client_intake_draft_consume_final_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF NEW.state = 'OPEN' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proof_consumptions c
             WHERE c.proof_id = NEW.proof_id
               AND c.consumer_kind = 'INTAKE_DRAFT'
               AND c.consumer_id = NEW.id
        ) THEN
            RAISE EXCEPTION 'Open draft requires INTAKE_DRAFT proof reservation' USING ERRCODE='23514';
        END IF;
    ELSIF NEW.state = 'CONSUMED' THEN
        IF NOT EXISTS (
            SELECT 1 FROM foundation.channel_proofs p
             WHERE p.id = NEW.proof_id
               AND p.state = 'CONSUMED'
               AND p.consumed_by_request_id = NEW.consumed_by_request_id
        ) OR NOT EXISTS (
            SELECT 1 FROM foundation.request_channel_origins o
             WHERE o.request_id = NEW.consumed_by_request_id
               AND o.proof_id = NEW.proof_id
               AND o.endpoint_id = NEW.endpoint_id
               AND o.identity_id = NEW.identity_id
               AND o.binding_id = NEW.binding_id
               AND o.consent_id = NEW.consent_id
        ) THEN
            RAISE EXCEPTION 'Consumed draft requires matching CONSUMED proof and origin' USING ERRCODE='23514';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE CONSTRAINT TRIGGER client_intake_draft_consume_final_guard
    AFTER INSERT OR UPDATE ON foundation.client_intake_draft
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION foundation.client_intake_draft_consume_final_guard();
```

**Исторические receipt не должны ломаться от нового отпечатка.** Это важное следствие, которого прежняя редакция не учла: если `channelFingerprintBody` дополнить `draftId` и `attachmentIntentIds`, то отпечаток **прежней** подачи А2 (без черновика) изменится, и законный повтор старой команды превратится в `IDEMPOTENCY_KEY_REUSED`.

Поэтому правило версионируется:

| Случай | Отпечаток |
|---|---|
| Подача **без** черновика | прежняя формула, байт в байт; `draftId`/`attachmentIntentIds` в неё не входят |
| Подача **с** черновиком | прежняя формула **плюс** `draftId` и `attachmentIntentIds` |

Так повтор старой команды остаётся повтором, а новая команда получает более строгий отпечаток. Смешивать нельзя: одна формула на оба случая либо ломает историю, либо не защищает файлы.

**Почему набор файлов обязан быть в отпечатке.** Без него повтор с тем же ключом и тем же телом формы, но с другим набором файлов неотличим от законного повтора, и сервер вернул бы прежний receipt, **молча проигнорировав** новые файлы.

**Replay проверяется до обработки файлов — и это правильно, но недостаточно.** `submitChannel` возвращает прежний receipt до работы с файлами ([channel.ts:522-531](../apps/api/src/requests/intake/channel.ts#L522)); при совпадении отпечатка это верно, а при несовпадении отпечаток уже дал отказ. Порядок остаётся, но он **обязан** опираться на отпечаток, включающий черновик и `attachmentIntentIds`.

**Тест, который это доказывает:** подача с черновиком `D1` и файлами `{f1,f2}`; повтор с тем же ключом и `{f1,f3}` → `IDEMPOTENCY_KEY_REUSED`; повтор с новым ключом и `D1` → отказ по однократности; **подача без черновика → прежний отпечаток и прежнее поведение**; попытка переписать `consumed_by_request_id` → отказ guard'а.

**Цена, которую надо назвать честно.** После открытия черновика существует идентичность и привязка человека, который может так и не отправить заявку. Это следствие решения «файлы раньше заявки», а не недосмотр.

### 4.1. Срок черновика: 24 часа (Q04c-1, Q04c-2)

Отсчёт идёт от `client_intake_draft.created_at`. По истечении **24 часов**:

1. черновик закрывается с причиной `PRESUBMIT_EXPIRED`;
2. непривязанные публикации этого черновика стираются вместе с байтами;
3. привязка деактивируется — **как решил владелец** (Q04c-1);
4. факт уборки пишется в аудит.

**Решение владельца сохранено буквально: привязка деактивируется.** Прежняя редакция этого контракта самовольно заменила деактивацию на «привязка остаётся», и это было неправильно: я не вправе менять решение владельца, даже когда вижу проблему. Здесь решение приводится как принято, а проблема выносится владельцу отдельным вопросом.

**Проблема, которую владелец решил (Q04c-7 = A), а не обойти.** Деактивация привязки конфликтует с принятым P07-02, поэтому решение включает его правку:

- [02 §3.5](P07-02-CONTRACT.md#35-неоднозначность-и-конфликт) запрещает автоматическое восстановление отозванной привязки;
- `everBound` реализует запрет буквально ([continuation.ts:781-786](../apps/api/src/requests/identity/continuation.ts#L781)): если endpoint когда-либо был привязан и теперь не привязан, ответ `BINDING_REVOKED`, а на границе истории — нейтральный 404.

Значит после деактивации по таймеру тот же человек **не сможет подать заявку вообще**: привязки нет, восстановить её автоматически нельзя. Это не возражение против решения владельца, а его последствие, которое надо выбрать осознанно.

| Вариант для владельца | Следствие |
|---|---|
| **A. Деактивировать привязку, как решено** | Человек, не отправивший заявку за 24 часа, теряет канал до ручной перепривязки. Нужен явный путь перепривязки (новое доказательство номера как первая привязка) |
| **B. Деактивировать только «провизорную» привязку, созданную черновиком** | Требует отдельного статуса привязки (`PROVISIONAL`), которого сейчас нет; затрагивает 02 и `everBound` |
| **C. Не деактивировать привязку, убирать только черновик** | Привязка остаётся, человек может подать снова; это то, что предлагала редакция 480, но это **изменение решения владельца** |

Владелец выбрал **A** 02.12.2026, и вместе с ним согласована правка 02 (§4.2). Деактивация и перепривязка описываются как одна пара: отдельно друг от друга они либо бесполезны, либо опасны.

**Какую привязку разрешено деактивировать — и какую нельзя.** Это место прежняя редакция описала неверно, и ошибка была опасной: правило «создана этим черновиком и нет других **открытых** черновиков» пропускало уже созданные заявки.

**Дыра, которую это открывало.** `D1` создаёт привязку (`created_binding = true`). `D2` пользуется ею и **успешно создаёт заявку**. Через сутки `D1` истекает: других открытых черновиков нет, значит по прежнему правилу привязка деактивируется — и заявка `D2` остаётся без действующего основания доступа. Уборка брошенного черновика сломала бы живую заявку.

**Обратный случай тоже не был определён.** `D1` истёк, пока `D2` открыт → уборка `D1` не тронула привязку (есть открытый `D2`). Затем истекает `D2`, у которого `created_binding = false` → **никто** не деактивирует привязку. Признак «создала ли эта подача» отвечал не на тот вопрос.

**Правильное правило: решение принимает состояние привязки, а не состояние одного черновика.** Уборка не «деактивирует свою привязку», она спрашивает про привязку:

```sql
-- отозвать привязку B можно, только если ВСЁ ниже верно
NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
             WHERE d.binding_id = B AND d.state = 'OPEN' AND d.expires_at > clock_timestamp())
AND NOT EXISTS (SELECT 1 FROM foundation.request_channel_origins o
                 WHERE o.binding_id = B)                      -- заявка уже создана
AND NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                 WHERE d.binding_id = B AND d.consumed_by_request_id IS NOT NULL)
AND NOT EXISTS (SELECT 1 FROM foundation.history_group_memberships m
                 WHERE m.identity_id = B_identity_id)         -- участник группы 04a
AND NOT EXISTS (SELECT 1 FROM foundation.history_group_invitations i
                 WHERE i.inviter_identity_id = B_identity_id AND i.state = 'PENDING')
AND NOT EXISTS (SELECT 1 FROM foundation.channel_link_confirmations c
                 WHERE (c.old_binding_id = B OR c.new_binding_id = B) AND c.state = 'ISSUED') -- открытое Б3.1
AND EXISTS (SELECT 1 FROM foundation.client_intake_draft d
             WHERE d.binding_id = B AND d.created_binding = true)  -- её создала подача, а не человек ранее
```

| Проверка | Что предотвращает |
|---|---|
| нет открытого черновика на этой привязке | уборка одного не ломает другой |
| нет `request_channel_origins` на этой привязке | **закрывает дыру с `D2`**: созданная заявка держит привязку живой |
| нет потреблённого черновика на эту привязку | то же, на случай если origin ещё не записан |
| привязку создала **какая-то** подача | не трогаем привязку, созданную обычным путём, — решение владельца касается брошенной подачи |

**`created_binding` остаётся, но меняет роль.** Это признак происхождения привязки, а не «моя/чужая»: `EXISTS` по любой подаче делает правило детерминированным в обратном случае — `D2` с `created_binding = false` всё равно видит, что привязку создала `D1`, и уборка срабатывает один раз, когда исчезают все держатели.

**Уборка берёт тот же порядок блокировок, что и 02, и перечитывает перед отзывом.** Прежняя редакция описывала только предикаты, но не говорила, под какими блокировками они выполняются, — а без этого проверка `NOT EXISTS` бесполезна: конкурентная подача `D2` или интегрированный вызов A2 может закоммитить `request_channel_origins` **между** проверкой и отзывом.

Уборка выполняется в транзакции с единым 10-шаговым порядком [04 §3.4](P07-04-CONTRACT.md#34-единый-порядок-блокировок-для-всех-путей-p07), дополненным объектами 04c (§5.1):

| Шаг | Блокировка | Зачем уборке |
|---|---|---|
| 0 | `file_runtime_epochs FOR SHARE` | единый шаг 0 файлового контура |
| 1 | shared advisory по участвующим подключениям | как у всех путей 02 |
| 2b | `p07_endpoint_lock_key(connectionId, subject)` | сериализует с `allocateBindingVersion` |
| 3–4 | `channel_endpoints` и `endpoint_bindings FOR UPDATE` | **ключевой шаг**: отзыв привязки идёт под ней же |
| 5 | `p07_identity_lock_key(id)` | сериализует с 04a, отзывом согласия и настройками |
| 9 | `client_intake_draft FOR UPDATE`, `client_file_intents FOR UPDATE`, `client_file_privacy_controls FOR UPDATE` | заявок у `OPEN`-черновика ещё нет; шаг 7 пропускается |

**Перечитывание обязательно, и оно идёт после блокировки.** Предикаты `NOT EXISTS` вычисляются **внутри** транзакции уборки, после взятия блокировок шагов 3–4, а не заранее. Причина прямая: подача `D2`, создающая `request_channel_origins`, тоже берёт блокировку endpoint'а и привязки, поэтому она либо завершится **до** проверки уборки (и уборка увидит origin), либо **после** отзыва (и тогда увидит отозванное основание и откажет по `NOT_FOUND`, см. ниже). Промежуточного состояния, в котором обе проходят, не существует.

**Отзыв — один `UPDATE` с предикатом, а не отдельная проверка.** Как и с черновиком (§4), доказательством служит `rowCount`:

```sql
UPDATE foundation.endpoint_bindings b
   SET state='REVOKED', revoked_at=clock_timestamp(), revoke_reason='PRESUBMIT_EXPIRED'
 WHERE b.id=$binding_id AND b.state='ACTIVE'
   AND NOT EXISTS (SELECT 1 FROM foundation.request_channel_origins o WHERE o.binding_id=b.id)
   AND NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                    WHERE d.binding_id=b.id AND d.state='OPEN' AND d.expires_at > clock_timestamp())
   AND NOT EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                    WHERE d.binding_id=b.id AND d.consumed_by_request_id IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM foundation.history_group_memberships m
                    WHERE m.identity_id=b.identity_id)
   AND NOT EXISTS (SELECT 1 FROM foundation.history_group_invitations i
                    WHERE i.inviter_identity_id=b.identity_id AND i.state='PENDING')
   AND NOT EXISTS (SELECT 1 FROM foundation.channel_link_confirmations c
                    WHERE (c.old_binding_id = b.id OR c.new_binding_id = b.id) AND c.state='ISSUED')
   AND EXISTS (SELECT 1 FROM foundation.client_intake_draft d
                WHERE d.binding_id=b.id AND d.created_binding = true)
```

**Условие `EXISTS (created_binding = true)` обязано быть и в `UPDATE`.** Это исправление: прежняя редакция держала его только в описании, а в самом операторе пропускала. Без него уборка отозвала бы **любую** активную привязку без черновиков и заявок — включая созданную обычным путём, то есть решение владельца распространилось бы на людей, которые просто привязались и ещё ничего не отправили. Шесть `NOT EXISTS` и один `EXISTS` должны совпадать дословно: расхождение между описанием и оператором — это и есть способ выпустить неоговорённый отзыв.

`rowCount = 0` означает «отзывать нельзя или уже нечего» — уборка не ошибка, а идемпотентный пропуск. Условия продублированы в `UPDATE`, потому что проверка отдельным `SELECT` и запись отдельным `UPDATE` оставляют окно между ними; здесь же решение и запись — один оператор.

**Черновик хранит `binding_id`** — без него проверки выше нечем выполнить, и `created_binding` был бы бесполезен.

**`D2` с черновиком и A2 без черновика — два разных пути, и их нельзя описывать одной фразой.** Это самое тонкое место, и прежняя редакция его смазывала: она обещала «после уборки подача получит `BINDING_REVOKED`», но §4.2 правит `everBound` так, чтобы он **игнорировал** именно `PRESUBMIT_EXPIRED`. Эти два утверждения относятся к разным вызовам.

| Вызов | Что у него есть | Что происходит после уборки |
|---|---|---|
| **`D2` — черновик, закреплённый за отозванной привязкой** | `client_intake_draft.binding_id = B`, `state='OPEN'` | **Отказ.** Его основание — конкретная привязка `B`, а она отозвана. Проверка идёт по черновику, а не по `everBound`: черновик ссылается на неактивную привязку |
| **A2 — интегрированный вызов без черновика** | свежее доказательство номера, привязки не указывает | **Проходит.** `everBound` возвращает `false` (единственная строка отозвана с `PRESUBMIT_EXPIRED`), значит это обычный первый контакт: создаётся **новая** привязка с новой версией (§4.2) |

**Почему это правильно, а не лазейка.** Уборка отзывает привязку **только** когда за ней нет ни открытого черновика, ни заявки, ни потреблённого черновика. Значит `D2` в момент отзыва быть не могло — он открылся **после** уборки, и его `binding_id` указывает на уже мёртвую строку. Такой черновик обязан отказать: он опирается на основание, которого больше нет. A2 же приходит с новым доказательством и начинает с чистого листа — ровно то, что решил владелец.

**Отказ `D2` — это `NOT_FOUND`, а не `BINDING_REVOKED`.** Существование отозванной привязки не подтверждается клиенту; `BINDING_REVOKED` остаётся ответом `decideContinuation` для истории 02, а не для файлового черновика.

**Из этого следует требование к реализации:** привязка черновика проверяется **по состоянию строки**, а не через `everBound`. Черновик спрашивает «активна ли `B`», а не «был ли endpoint когда-либо привязан».

**Почему для A2 нужна правка 02.** Сегодня `everBound` считает **любую** строку привязки для endpoint, без фильтра по состоянию ([continuation.ts:372-375](../apps/api/src/requests/identity/continuation.ts#L372)):

```sql
SELECT 1 FROM foundation.endpoint_bindings WHERE endpoint_id=$1 LIMIT 1
```

Отозванная привязка остаётся строкой, поэтому `everBound` вернул бы `true` и для A2, а `decideContinuation` ответил бы `BINDING_REVOKED` ([continuation.ts:786](../apps/api/src/requests/identity/continuation.ts#L786)). Значит **вариант A в текущем 02 неисполним**: деактивировать привязку и потом «привязаться заново» нельзя — путь закрыт. Именно эту строку и меняет §4.2.

Отсюда уточнение вариантов, которые были предложены владельцу:

| Вариант | Что требуется на самом деле |
|---|---|
| **A** | Деактивация **плюс правка 02**: `everBound` перестаёт считать строки, отозванные уборкой черновика. Без правки 02 вариант A блокирует человека навсегда |
| **B** | Статус `PROVISIONAL` плюс правка `everBound` — тоже изменение 02 |
| **C** | Не деактивировать; правок в 02 не требуется, но это изменение решения владельца |

### 4.2. Решение владельца по Q04c-7: вариант A

**Владелец выбрал A 02.12.2026: деактивировать привязку и разрешить перепривязку.** Значит правка 02 — согласованная часть среза, а не пожелание.

**Правка должна быть узкой: уборка черновика — не событие безопасности.** `revoke_reason` уже различает причины: `NUMBER_REISSUED`, `CONTINUATION`, `NUMBER_CHANGED`, `CONSENT_CHANGED` ([continuation.ts:1318](../apps/api/src/requests/identity/continuation.ts#L1318), [link-confirmation.ts:518](../apps/api/src/requests/identity/link-confirmation.ts#L518), [number-change.ts:159-161](../apps/api/src/requests/identity/number-change.ts#L159)). Все они означают смену контроля над номером или отзыв согласия — и должны по-прежнему блокировать. Наша причина другая.

Точная замена `everBound`:

```sql
SELECT 1 FROM foundation.endpoint_bindings
 WHERE endpoint_id=$1 AND revoke_reason IS DISTINCT FROM 'PRESUBMIT_EXPIRED'
 LIMIT 1
```

**Почему один предикат, а не «state='ACTIVE'».** `IS DISTINCT FROM 'PRESUBMIT_EXPIRED'` истинно для активной строки (там `revoke_reason IS NULL`) и для любой строки, отозванной по серьёзной причине; ложно — только для строки, снятой уборкой черновика. Поэтому предикат отвечает на нужный вопрос: «было ли у этого endpoint событие привязки, кроме нашей уборки».

**Смешанный случай обрабатывается правильно.** Если endpoint сначала отозвали как `NUMBER_REISSUED`, а потом ещё раз сняли уборкой, predicate вернёт `true` (строка с `NUMBER_REISSUED` подходит), и перепривязка останется запрещённой. Фильтр по `state='ACTIVE'` такой случай пропустил бы и открыл дыру.

**Что ещё требуется в 02:**

| Требование | Зачем |
|---|---|
| `revoke_reason='PRESUBMIT_EXPIRED'` при уборке | значение входит в `varchar(24)` и в существующий `endpoint_bindings_revoke_check`; отдельная миграция колонки не нужна |
| Перепривязка идёт **обычным** путём первой привязки: доказательство номера | 04c не вводит сокращённого пути; иначе уборка стала бы способом обойти проверку |
| `decideContinuation` отвечает `BINDING_REVOKED` только если `everBound` истинен по новому предикату | иначе правка `everBound` не изменит поведение ([continuation.ts:786](../apps/api/src/requests/identity/continuation.ts#L786)) |
| **`resolveBinding` перестаёт вставлять `binding_version = 1`** | см. ниже: обычный путь версии не назначает, а версия обязана продолжать цепочку |

**Версия привязки — отдельная правка, которой прежняя редакция не требовала.** Здесь я ошибался дважды: считал, что «обычного пути» достаточно, и ссылался на `binding-successors` как на механизм продолжения версии. Он им не является.

Факты по коду:

| Что | Как есть сейчас |
|---|---|
| обычный путь создания привязки | `INSERT … binding_version = 1` **жёстко** ([channel.ts:308-311](../apps/api/src/requests/intake/channel.ts#L308)) |
| что распознаёт `binding-successors` | только сохранённые переходы Г3 (`B31`/`PRIOR_ACCOUNT_CONFIRMED`) и `NUMBER_CHANGED`/`CONSENT_CHANGED` ([binding-successors.ts:4-9](../apps/api/src/requests/identity/binding-successors.ts#L4), [:25](../apps/api/src/requests/identity/binding-successors.ts#L25)) |
| чего он требует | **сохранённого ребра** той же идентичности и **ровно +1** к версии ([binding-successors.ts:31-36](../apps/api/src/requests/identity/binding-successors.ts#L31)) |

Отсюда: `PRESUBMIT_EXPIRED`-ребра не существует, поэтому `binding-successors` перепривязку **не увидит**, а вставка версии `1` дала бы двум разным привязкам один номер — БД это пропустит, но предусловие по версии станет неоднозначным (см. ниже).

**Как назначается версия:**

```sql
-- под блокировкой endpoint'а, внутри той же транзакции, что и INSERT
SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($connection_id, $subject));
-- затем: максимум по ENDPOINT'у, а не по идентичности
binding_version = (SELECT coalesce(max(binding_version), 0) + 1
                     FROM foundation.endpoint_bindings
                    WHERE endpoint_id = $endpoint_id)
```

**Максимум берётся по endpoint'у, а не по `(endpoint_id, identity_id)`.** Это исправление: прежняя редакция ограничивала `max` идентичностью, и это оставляло дыру.

Причина в области действия токена. `expectedBindingVersion` сверяется с версией привязки, которую заперли **для этого endpoint'а** (`lockBindingScope`), а `input.identityId` при этом **опционален** ([number-change.ts:229-230](../apps/api/src/requests/identity/number-change.ts#L229), [:246](../apps/api/src/requests/identity/number-change.ts#L246)). Токен не несёт идентичность — только endpoint и номер версии.

Что пошло бы не так при `max` по идентичности: после уборки обычный резолвер вправе выбрать **другую** идентичность (свежее доказательство другого свободного номера или изоляция Б3). Для новой идентичности `max` по `(endpoint, identity)` вернул бы `1`, а старый токен `1` от прежней привязки совпал бы — предусловие прошло бы против привязки, которую клиент не видел.

Поэтому версия уникальна **в пределах endpoint'а**, а `+1` считается по всем его привязкам независимо от идентичности.

**Фактическая версия обязана вернуться наружу, а не быть `1`.** Второе исправление: `resolveBinding` версию не возвращает, а вызывающие её места подставляют литерал `1` — `bindingVersion: 1` в результате `CONTINUED` ([continuation.ts:914-915](../apps/api/src/requests/identity/continuation.ts#L914)) и в результате `CREATED` ([continuation.ts:936-937](../apps/api/src/requests/identity/continuation.ts#L936)). Значение в БД при этом будет `max+1`, то есть ответ разойдётся с БД, и следующий `expectedBindingVersion` клиента окажется неверным.

**Версию назначает один выделитель, а не каждый `INSERT` по-своему.** Это ключевое требование, и прежняя редакция его не формулировала — она перечисляла места возврата, но не говорила, что привязку создают **два разных** пути.

| Путь создания привязки | Как сейчас | Проблема |
|---|---|---|
| обычный контакт | `resolveBinding` → `INSERT … 1` | нужен `max+1` по endpoint'у |
| **изоляция Б3/Б4** | `createIsolation` делает **свой** `INSERT` и **не вызывает** `resolveBinding`: `VALUES ($1,$2,$3,1,'ACTIVE','LOCAL_ONLY',…)` ([continuation.ts:590-592](../apps/api/src/requests/identity/continuation.ts#L590)), возвращает `{ identityId, bindingId, decisionId }` **без версии** ([continuation.ts:603](../apps/api/src/requests/identity/continuation.ts#L603)) | тот же литерал `1` и отсутствующая версия |

**Чем это грозило.** После уборки путь Б3/Б4 создал бы изолированную привязку с версией `1` при живом отозванном `1` — ровно то, что запрещает правило «версия уникальна по endpoint'у» выше и проверяет тест. Правка одного `resolveBinding` этот путь не затрагивает вообще.

Поэтому требуется **единый выделитель версии** — функция, которая под блокировкой endpoint'а считает `max+1` по `endpoint_id` и используется **всеми тремя** путями вставки `endpoint_bindings`:

| Место | Что должно измениться |
|---|---|
| выделитель версии | одна функция (`allocateBindingVersion(client, endpointId)`), вызывается под `p07_endpoint_lock_key`; `max+1` по `endpoint_id` |
| `resolveBinding` | использует выделитель (и возвращает фактическую `binding_version` из БД в том числе в ветке уже активной привязки [channel.ts:300-306](../apps/api/src/requests/intake/channel.ts#L300)) |
| `createIsolation` | **использует тот же выделитель** вместо литерала `1`; возвращает `bindingVersion` вместе с `identityId`, `bindingId`, `decisionId` |
| `recordReissue` (`Б4`) | **использует тот же выделитель** ([continuation.ts:1496-1500](../apps/api/src/requests/identity/continuation.ts#L1496)) вместо `isolated === undefined ? 1 : isolated.version + 1` |
| `decideContinuation` (пустая идентичность после `PRESUBMIT_EXPIRED`) | если у держателя открытого периода `phone_identity_numbers` все прежние привязки имели только `revoke_reason = 'PRESUBMIT_EXPIRED'`, нет ни заявок (`request_channel_origins`), ни членств в группах, ни перевыдачи номера — возврат этого же номера (даже спустя >= 6 мес.) **продолжает пустую идентичность с нормальным режимом канала** (`ALLOWED` в TG / `CONSENT_REQUIRED` в MAX), а не применяет штрафную изоляцию `Б3 / LOCAL_ONLY` |
| `CONTINUED` | `bindingVersion: binding.version`, а не `1` ([continuation.ts:1050](../apps/api/src/requests/identity/continuation.ts#L1050)) |
| `CREATED` | то же ([continuation.ts:1072](../apps/api/src/requests/identity/continuation.ts#L1072)) |
| Изолированный результат в ответе резолвера | `bindingVersion` из `createIsolation` |

**Требование к реализации названо жёстко:** если выделитель версии останется «в двух экземплярах», правило перестанет держаться при первом же изменении одного из них. Дублирование литерала `1` в двух `INSERT` — это и была исходная причина.

**Повторный (replayed) результат не пересчитывает версию.** Ответ берётся из сохранённого результата команды. Если 02 при повторе перечитывает строку привязки, это **та же самая** неизменяемая строка, поэтому версия совпадает; пересчёт `max+1` при повторе недопустим — он выдал бы номер, которого в БД нет.

**Как это проверить в 02:** тест на повтор той же команды должен вернуть ту же версию, что и первый вызов, и не создавать вторую привязку. Это и есть проверка неизменяемости, а не догадка о поведении кода.

**Блокировка — именно та, что уже используется в 02.** Здесь прежняя редакция ошибалась дважды: я написал `p07_connection_lock_key($endpoint_id)`. Функция `foundation.p07_connection_lock_key(uuid)` **существует** ([025:40](../prisma/migrations/20261201000100_p07_channel_identity/migration.sql#L40)) — неверны были схема в вызове и выбранный ключ, а не существование функции. Блокировка endpoint'а в 02 — это `foundation.p07_endpoint_lock_key(connectionId, subject)` ([continuation.ts:149-154](../apps/api/src/requests/identity/continuation.ts#L149)):

```sql
SELECT pg_advisory_xact_lock(foundation.p07_endpoint_lock_key($1::uuid,$2::text))
```

| Свойство | Значение | Почему важно |
|---|---|---|
| Функция | `p07_endpoint_lock_key`, **не** `p07_connection_lock_key` | это разные пространства ключей: `p07_connection_lock_key` запирает подключение, а нам нужен endpoint |
| Ключ | `(connectionId, subject)`, **не** `endpoint_id` | у первого контакта ещё нет строки endpoint'а; ключ по идентификатору строки не сериализовал бы два одновременных первых контакта |
| Схема | `foundation.`, явно | в репозитории `search_path` обычно закреплён; вызов без схемы разрешился бы иначе или не разрешился вовсе |
| Владелец | 02, тот же код | **блокировки на разных ключах не сериализуются**: ни своё пространство, ни своя схема не остановили бы писателя 02 |

Это и есть причина, по которой нельзя завести «удобную» блокировку: сериализация работает только когда обе стороны берут **один и тот же** ключ.

**Почему нужна блокировка endpoint'а, а не `FOR UPDATE` на привязке.** Активной привязки в этот момент **нет** — её только собираются создать, поэтому `SELECT … FOR UPDATE` на ней ничего не блокирует (это та же ловушка, что с первой привязкой в §5.1).

**Уникального ключа на версию нет — и это не главное.** Прежняя редакция говорила «версия `1` столкнулась бы с уже существующей». Это неверно как описание ограничения: уникального ключа на `(endpoint_id, binding_version)` **нет** — в 025 есть только `endpoint_bindings_active_endpoint_key` по `(endpoint_id) WHERE state='ACTIVE'` и `CHECK (binding_version >= 1)` ([025:236-243](../prisma/migrations/20261201000100_p07_channel_identity/migration.sql#L236)). Вставка версии `1` прошла бы молча.

**Настоящая причина — версия служит токеном предусловия.** Она не идентификатор: `binding-successors` связывает строки по **явным** `old_binding_id`/`new_binding_id` ([binding-successors.ts:31-36](../apps/api/src/requests/identity/binding-successors.ts#L31)), поэтому «неотличимы по номеру» — тоже неверная формулировка. Но версия сверяется как ожидаемое значение в командах: `binding.version !== input.expectedBindingVersion` → `PRECONDITION_FAILED` ([number-change.ts:246](../apps/api/src/requests/identity/number-change.ts#L246), [:305](../apps/api/src/requests/identity/number-change.ts#L305)). Дубликат номера сделал бы предусловие неоднозначным: клиент, ожидающий версию `1`, прошёл бы против **другой** привязки с тем же номером. Плюс `binding-successors` требует ровно `+1`, так что цепочка тоже перестала бы сходиться.

Поэтому версия обязана возрастать **по смыслу**, даже когда БД этого не требует.

**Перепривязка — не преемник D25, и это надо сказать прямо.** Ребро в `identity_number_changes` или `channel_binding_consent_changes` **не пишется**: ни контроль над номером, ни согласие не менялись — мы лишь убрали свою же брошенную привязку. Следствия:

| Вопрос | Ответ |
|---|---|
| Считается ли новая привязка преемником прежней для D25? | **Нет.** `binding-successors` её не вернёт, и это осознанно |
| Нужно ли ребро, чтобы история сошлась? | Нет: у брошенной подачи нет заявок, значит нет истории, которую надо связывать |
| Что если владелец захочет видеть связь? | Это отдельное решение с новым ребром и новым `revoke_reason`-контрактом, а не побочный эффект уборки |

**Новая привязка — обычная, не «восстановленная».** Она создаётся тем же путём, что первая, с тем же доказательством номера; отличается только версией. Никакого особого статуса (§ «Черновик не создаёт провизорную привязку»).

**Порядок выката обязателен и он несимметричен.** Уборка черновика и правка `everBound` — из разных срезов, поэтому:

| Порядок | Последствие |
|---|---|
| 02 изменён **до или вместе** с 04c | правильно: первая же уборка оставляет человеку рабочий путь возврата |
| 04c выкачен **раньше** правки 02 | **недопустимо**: первая уборка отзывает привязку, `everBound` считает её, и человек блокируется навсегда без возможности вернуться |

Отсюда правило: **уборка в 04c включается только при подтверждённой правке 02.** Если правки нет, уборка файлов работает, а деактивация привязки не выполняется — лучше оставить привязку, чем выпустить необратимую блокировку.

**Черновик не создаёт «провизорную привязку».** Отдельного статуса привязки в этом контракте не вводится: привязка либо есть и подтверждена доказательством, либо её нет. Вариант B — это изменение 02, а не деталь 04c.

**«24 часа» относятся к черновику, а не к праву подавать заявки.** Срок черновика и срок привязки — разные вещи, и второй управляется решением Q04c-7.

**Тот же срок применяется к непривязанной публикации** (Q04c-2). Два разных срока означали бы, что файл живёт дольше или меньше основания, на котором его приняли.

**Уборка не требует отдельной очереди.** Она расширяет существующий контур retention (§8) и пишет в журнал аудита.

---

## 5. Привязка к заявке: `request_files` не меняется

**Ключевое решение: 04c не добавляет в `request_files` ни одной колонки.** C-файл связывается с заявкой **отдельной relation** `request_client_files(request_id, file_id, ...)`.

Почему это важно, видно на истории 035. Чтобы дать `request_files` вторую ветвь подачи, миграция 035 была вынуждена: добавить `preliminary_id`, добавить **сгенерированный** `f_owner_session_id`, **удалить** прежний FK `(request_id, owner_session_id)`, добавить FK на сгенерированную колонку и добавить FK на ребро конвертации ([035:644-658](../prisma/migrations/20261203000200_p07_preliminary_phone_intake/migration.sql#L644)). Каждое из этих действий меняет точный набор, который сравнивает проба.

Если бы 04c пошёл тем же путём, он потребовал бы **третьей** ветви и третьего точного набора — и любая ошибка в нём роняла бы приёмку вложений P05. Отдельная relation убирает эту работу целиком: `request_files` остаётся ровно таким, каким его оставили 024 и 035.

| Ветвь подачи | Таблица | Кто пишет | Порядок |
|---|---|---|---|
| F-подача формы | `request_files` | P05, F-сессия | 024 |
| Конвертация предварительного | `request_files` | 035, `preliminary_id` | 035 |
| **Клиент канала** | **`request_client_files`** | **04c** | **037** |

Три ветви не конфликтуют, потому что живут в разных relation. Одна заявка может иметь файлы из нескольких ветвей — это нормально и не требует исключительности, в отличие от F-ветвей, которые исключают друг друга внутри одной таблицы.

**Привязка атомарна с созданием заявки (и контролируемый догоняющий bind).** Публикация, готовая до заявки, присоединяется в транзакции создания заявки. Для файлов из `draft.selected_intent_ids`, которые на момент `submitChannel` ещё обрабатывались, воркер публикации `publishClientFile` привязывает их к `consumed_by_request_id` (в пределах `intent.created_at + 24h`), если права и статус заявки всё ещё действительны. Не выбранные при подаче или осиротевшие публикации закрытых черновиков **никогда** не привязываются к заявке.

**Команды `04c` в `ClientProjection.allowedCommands`.** Срез `04c` добавляет в клиентский интерфейс карточки две исполнимые команды: `'UploadRequestFile'` (догрузка к существующей заявке) и `'DetachRequestFile'` (снятие файла с заявки — работает как для бот-файлов `C`, так и для веб-файлов `F` по решению Q04-15).

**Повторная привязка запрещена.** `PRIMARY KEY(request_id, file_id)` и `UNIQUE(file_id)` в `request_client_files`: один файл принадлежит одной заявке. Повторный `submitChannel` с тем же ключом идемпотентности возвращает прежний результат и не перепривязывает файлы.

### 5.1. Догрузка к созданной заявке (Q04c-4)

Догрузка **изменяет** заявку — создаёт новое файловое ребро, — поэтому это действие, а не чтение, и требования у него соответствующие.

**Контекст догрузки — не черновик, а сама заявка.** Прежняя редакция требовала `draft_id` у **всех** C-намерений, и это делало догрузку невыполнимой: заявка уже создана, черновика у неё нет и не будет. Правило разделяется:

| Случай | Контекст | Что обязательно |
|---|---|---|
| Файлы **до** заявки | `draft_id` | черновик открыт, не истёк, не потреблён; `intent.expires_at` (`created_at + 24h`) не истёк |
| Файлы **после** заявки (догрузка) | `request_id` | `draft_id` **NULL**; заявка существует и доступна; заявка не закрыта; `intent.expires_at` не истёк |
| Файлы, не успевшие стать `READY` к подаче | `draft_id`, затем привязка | черновик потреблён (`state = 'CONSUMED'`, `intent.id = ANY(draft.selected_intent_ids)`); непривязанные публикации догоняют в пределах **собственного** срока намерения `intent.expires_at = intent.created_at + interval '24 hours'` (§4), а срок `draft.expires_at` после `CONSUMED` к ним не применяется; после истечения `intent.expires_at` стираются планировщиком C-ветви (§8) |

Поэтому `client_file_intents.draft_id` **nullable**, а CHECK требует ровно один контекст:

```
(draft_id IS NOT NULL AND request_id IS NULL) OR (draft_id IS NULL AND request_id IS NOT NULL)
```

**Права проверяются и при создании намерения, и при окончательной привязке.** Это исправление: прежняя редакция проверяла права только при намерении, но между намерением и привязкой проходит обработка файла — секунды или минуты, — и за это время право может исчезнуть. Привязка обязана **перепроверить**:

| Проверка при bind | Почему именно при bind |
|---|---|
| живая привязка загружающего | отзыв привязки во время обработки |
| действующее `REQUEST_PROCESSING` черновика или загружающего | отзыв согласия во время обработки |
| `manage_allowed` исходной идентичности (для чужой заявки) | выключение управления во время обработки |
| заявка не закрыта (`CANCELLED`/`CLOSED`) | закрытие во время обработки |
| проверка контекста и срока при bind | для догоняющего файла черновика (`draft_id IS NOT NULL`): `draft.state = 'CONSUMED'`, `draft.consumed_by_request_id = $request_id`, `intent.id = ANY(draft.selected_intent_ids)` и **собственный** срок намерения `intent.expires_at > clock_timestamp()` (`intent.created_at + 24h`, `draft.expires_at` после `CONSUMED` не проверяется); для прямой догрузки (`draft_id IS NULL`): `intent.request_id = $request_id` и `intent.expires_at > clock_timestamp()` | истечение `intent.expires_at` или несогласованный контекст во время обработки |

Отказ на bind — `NOT_FOUND`, и файл **не привязывается**: он остаётся непривязанной публикацией и стирается по сроку. Молчаливая привязка «по правам, которые были при создании» недопустима.

**Конкурентные исходы bind определены явно — и порядок блокировок тоже.** Прежняя редакция говорила «выигрывает тот, кто взял блокировку первым», не называя порядок; это не определяет результат. Хуже: локальный список из пяти шагов **пропускал обязательные блокировки** контракта 04 и этим давал инверсию с уже принятым кодом.

**Порядок 04c — это единый 10-шаговый порядок [04 §3.4](P07-04-CONTRACT.md#34-единый-порядок-блокировок-для-всех-путей-p07), а не отдельный.** 04c не вводит свой список, а использует общие шаги:

| № | Блокировка (04 §3.4) | Что берётся в 04c |
|---|---|---|
| 0 | `foundation.file_runtime_epochs FOR SHARE` | всегда первой строкой в файловых путях (`ready-attachment.ts:18-21`) |
| 1 | shared advisory по всем участвующим подключениям | по возрастанию `connectionId` |
| 2a–2b | digest номера (если номерной путь) и `p07_endpoint_lock_key` (если создаётся привязка/черновик) | строго до `identity` |
| 3–4 | `channel_endpoints` и `endpoint_bindings` | `FOR SHARE` на чтении, `FOR UPDATE` при изменении/уборке |
| 5 | `p07_identity_lock_key(id)` по возрастающему `id` | сериализует с 04a, Г3/Б4/Б3.1 и отзывом согласия |
| 6 | `legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' FOR SHARE` | только для межканального документа (`REQUEST_PROCESSING` не блокируется) |
| 7 | `foundation.requests` (`FOR SHARE` на чтении/метаданных, `FOR UPDATE` при `bind`/`DetachRequestFile`) | — |
| 8 | `identity_visibility_settings`, `history_groups`, `history_group_memberships` (`FOR SHARE` на чтении/файлах!) | `FOR SHARE` не сериализует параллельные чтения участников группы между собой |
| 9 | `client_intake_draft FOR UPDATE` → `client_file_intents FOR UPDATE (ORDER BY id)` → `*_privacy_controls` (`FOR SHARE` на метаданных, `FOR UPDATE` при `claimRead`/`admitRead`/`DetachRequestFile`/удалении, `ORDER BY intent_id`) → `request_client_files` / `request_file_client_detachments` / `client_file_access_grants` | совпадает с P05 (`intent FOR UPDATE` → `control FOR UPDATE`) |

**Порядок внутри шага 9 фиксирован, а не «как получится».** Две транзакции, взявшие `intent` и `control` или пакет `intent_id` в разном порядке, дают взаимную блокировку.

**`FOR SHARE` на настройках не блокирует отсутствующую строку.** Это верно и важно: если строки `identity_visibility_settings` ещё нет, `FOR SHARE` не берёт ничего, и параллельная вставка умолчаний или отзыв согласия могут проскочить между проверками. Поэтому 04c опирается на `p07_identity_lock_key` (шаг 5), который сериализует первую вставку и отзыв согласия.

**Один порядок на все четыре операции.** bind, чтение, `DetachRequestFile` и удаление проходят шаги 0–9 в этом порядке (пропуская ненужные шаги без перестановки оставшихся). Разный порядок у двух из них дал бы взаимную блокировку.

**Составной FK `(intent_id, draft_id)` не защищает догрузку.** Это тонкость `MATCH SIMPLE`: при `draft_id IS NULL` составной ключ считается выполненным и ничего не проверяет. Поэтому:

| Случай | Как обеспечивается связь |
|---|---|
| Загрузка в черновике (`draft_id NOT NULL`) | составной FK `(intent_id, draft_id)` работает |
| Догрузка (`draft_id IS NULL`) | **guard под блокировкой**: `request_id` намерения совпадает с `request_id` привязки, публикация принадлежит этому намерению, заявка доступна |
| Связь «публикация → эта заявка» | не выводится из независимых FK; проверяется guard'ом: публикация создана этим намерением, намерение относится к этой заявке или этому черновику, который потреблён этой заявкой |

**Независимые FK на заявку и публикацию не доказывают, что публикацию можно привязать именно к этой заявке.** Это исправление: два FK по отдельности говорят лишь «заявка существует» и «публикация существует». Связь обеспечивает guard, а не пара ссылок.

**Закрытая заявка не принимает файлы.** `CANCELLED`/`CLOSED` — отказ `NOT_FOUND` (существование заявки не подтверждается), а не «загрузка в никуда».

**Истечение черновика не влияет на догрузку.** У догрузки нет черновика, поэтому её срок определяется только правами и квотой. Это следствие разделения контекстов, а не исключение из правила.

**Догрузка не переоткрывает заявку и не меняет её версию.** Файл — отдельная сущность; `requests.row_version` не двигается, `If-Match` карточки не инвалидируется. Иначе добавление фото ломало бы конкурентные команды по заявке.

**Квота та же:** догрузка считается в те же `max_owner_bytes` и `max_owner_files`, что и первичная загрузка (§8.1).

---

## 6. Проба схемы: третий набор не нужен, но каталог правится

Прежняя редакция этого раздела утверждала слишком много, и это надо разделить на две части — они проверяются разными механизмами.

**Часть первая: форма `request_files`.** Проба сравнивает точные наборы колонок и ограничений и при расхождении возвращает `DRIFTED` ([authorization.ts:602-611](../apps/api/src/files/file-lifecycle/authorization.ts#L602)). Сейчас в коде два набора: базовый `S3` и `P07` (после 035). Поскольку 04c не трогает `request_files`, **третий набор не нужен**:

| Физический порядок | Что видит проба | Ответ |
|---|---|---|
| 024 → 04c (без 035) | базовый набор | `S3` |
| 024 → 035 → 04c | набор `P07` (ветвь конвертации) | `S3` |
| 024 → 04c → 035 | базовый, затем набор `P07` | `S3` на обоих шагах |

**Часть вторая: каталог P07, и вот здесь прежняя редакция ошибалась.** Проба возвращает `S3` не сразу после проверки формы, а только если прошла ещё одна проверка:

```
return await probeP05Layer(client, 'S3') || await probeP07Catalog(client) ? 'S3' : 'DRIFTED';
```

([authorization.ts:632-646](../apps/api/src/files/file-lifecycle/authorization.ts#L632)). То есть `DRIFTED` получается и тогда, когда форма `request_files` цела, но **каталог P07 не совпал**. А каталог — это `P07_TABLES`, `P07_FUNCTIONS`, `P07_EXPECTED_MIGRATION_COUNT`, `P07_HISTORY_MANIFEST_DIGEST` и `P07_PHYSICAL_CONTRACT_DIGEST`.

**Следствие, которое 04c обязана учесть при реализации:**

1. Таблицы и функции 04c попадут в `P07_TABLES`/`P07_FUNCTIONS` — иначе физический контракт не описывает существующую схему.
2. Любое такое изменение меняет `P07_PHYSICAL_CONTRACT_DIGEST` и `P07_HISTORY_MANIFEST_DIGEST`, то есть **пины надо пересчитать и зафиксировать** в том же коммите.
3. `P07_EXPECTED_MIGRATION_COUNT` растёт на число добавленных каталогов.
4. **Поддерживаемый профиль выбирается один — это решение среза, а не «оба варианта равны».** Каталог измеряет фактический набор объектов, поэтому «04 без 03» и «03 затем 04» дают **разные** дайджесты. Прежняя редакция оставляла выбор открытым, одновременно объявляя оба порядка допустимыми.

**Решение: поддерживается естественный порядок `03a → 03b → 04a → 04b → 04c`.** Обоснование: 04b требует карточку и handle, а они опираются на заявки, созданные 03. Профиль «04 раньше 03» нужен только для отладки и приёмкой не является.

| Порядок | Статус | Ожидание приёмки |
|---|---|---|
| `03a → 03b → 04a → 04b → 04c` | **поддерживаемый** | пины пересчитаны, `probeP07Catalog` возвращает `true` |
| 04c раньше 035 или 03 | отладочный | запускается, но **не является приёмкой**; совпадение пина не требуется |
| 04c в обход 04a/04b | не поддерживается | миграция применяется, приёмка не выдаётся |

**`probeP07Catalog` возвращает `boolean`, а не метку.** Это исправление: прежняя редакция писала «отвечает `S3`», но у функции другая сигнатура — `Promise<boolean>` ([p07-profile-catalog.ts:154](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L154)), и она участвует в выражении `probeP05Layer(...) || probeP07Catalog(...) ? 'S3' : 'DRIFTED'` ([authorization.ts:646](../apps/api/src/files/file-lifecycle/authorization.ts#L646)). Метку `S3`/`DRIFTED` формирует вызывающая проба, а не каталог. Поэтому ожидание приёмки формулируется так: **каталог возвращает `true`, и только тогда проба отвечает `S3`**; `false` от каталога даёт `DRIFTED` даже при целой форме `request_files`.

**Один профиль — один пин.** Двух профилей в этом срезе не вводится: это удвоило бы пины и тесты ради порядка, не нужного для приёмки. Если позже понадобится «04 без 03» как поддерживаемый, это отдельное решение с отдельным профилем.

**Чего 04c НЕ ломает.** Форму `request_files` — это доказано выше. Поэтому фраза «приёмка вложений P05 не может сломаться» верна **только про форму**: `request_client_files` невидима для сравнения наборов, потому что проба фильтрует по имени `request_files`.

**Что 04c обязана проверить в тестах:**

- `probeP07Catalog` возвращает `true`, и проба отвечает `S3`, на поддерживаемом порядке;
- `request_client_files` не попала в набор и не может попасть — проба фильтрует по имени relation;
- пересчитанные пины совпадают на поддерживаемом порядке;
- отладочный порядок, если он запускается, **явно** даёт `DRIFTED` с понятной причиной, а не необъяснимый отказ.

---

## 7. Авторизация чтения

Чтение файлов заявки в `04c` — **двухветвевое** (покрывает и бот-файлы `C` из `request_client_files`, и ранее допущенные веб-файлы `F` из `request_files` у заявок `03a`/`03b`) и проходит три шага:

- **Ветвь `F` (`source_kind = 'F'`):** `foundation.request_files rf` JOIN `file_upload_intents fui` (`fui.id = rf.intent_id`) JOIN `file_publications` JOIN `file_privacy_controls` (`delete_state = 'OPEN' AND access_epoch = 1`) при условии `NOT EXISTS (SELECT 1 FROM foundation.request_file_client_detachments d WHERE d.request_id = rf.request_id AND d.file_id = rf.file_id)`. Для уже привязанного `F`-файла сроки браузерной `F`-сессии (`s.expires_at`) и `file_upload_intents.expires_at` **не проверяются**, но его исходное согласие `file_consent_id = fui.consent_record_id` обязано быть действующим (`GIVEN`, не перекрыто `REVOKED` по `supersedes_id` и не `UNRESOLVED` в `restore_unresolved_scopes`).
- **Ветвь `C` (`source_kind = 'C'`):** `foundation.request_client_files rcf` (`state = 'LIVE'`) JOIN `client_file_intents cfi` (`cfi.id = rcf.intent_id`) JOIN `client_file_publications` JOIN `client_file_privacy_controls` (`delete_state = 'OPEN' AND access_epoch = 1`). Помимо согласия заявки (`origin_consent_id = request_channel_origins.consent_id`), обязано действовать точное согласие загрузки **этого файла** (`file_consent_id = cfi.owner_consent_id`: `REQUEST_PROCESSING`, `action = 'GIVEN'`, не перекрыто `REVOKED` по `supersedes_id` и не `UNRESOLVED` в `restore_unresolved_scopes`).

**Формат `ClientProjection.files` (согласовано с [04 §8](P07-04-CONTRACT.md#8-ts-типы)).** Для своей заявки или при `files_visible = true` возвращается массив `{ readonly id: string; readonly mime: string; readonly bytes: number }[]` (без несуществующего поля `name`, сортировка `ORDER BY file_id ASC`; при 0 файлов — `[]`), **включающий только файлы, у которых действующие оба согласия (`origin_consent_id` заявки И `file_consent_id` самого файла)**. Если участник группы Б отозвал свой `owner_consent_id`, загруженный им файл немедленно исчезает из `ClientProjection.files` для **всех** читателей (включая владельца заявки А), тогда как сама заявка А и остальные файлы с действующими согласиями остаются доступными. Для чужой заявки при `files_visible = false` возвращается `files: null`.

| Шаг | Что проверяется | Отказ |
|---|---|---|
| `authorizeMetadata` | живая привязка читателя; доступ к заявке по [04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа) (включая `RevocationRuntimeGate` и отсутствие `restore_unresolved_scopes`); `files_visible` исходной идентичности (или своя заявка); **действующие оба `REQUEST_PROCESSING` — `origin_consent_id` заявки И `file_consent_id` самого файла (`cfi.owner_consent_id` / `fui.consent_record_id`)**; живая публикация из ветви `F` или `C`. Пишет аудит раскрытия `P07_READ_CLIENT_FILE` на отдельном соединении (`synchronous_commit = on`) до возврата ответа | `NOT_FOUND` |
| `claimRead` | **сам создаёт допуск** в `client_file_access_grants` с полной областью (§7, §10, включая `origin_consent_id` и `file_consent_id`), повторно проверяя права, оба согласия и эпох под блокировкой (квота Q04-16: ≤ 1 активного допуска на `(publication_id, reader_identity_id)`) | `NOT_FOUND` / `ACCESS_LIMIT` |
| `admitRead` | перед каждым chunk: проверяет подлинность `(claim_id, reader_identity_id, reader_endpoint_id)` — чужой/неизвестный `claim_id` даёт `NOT_FOUND`; подлинный claim этого читателя, у которого истёк `expires_at`, стоит `fenced_at IS NOT NULL`, **отозвано или `UNRESOLVED` любое из двух согласий (`grant.origin_consent_id` или `grant.file_consent_id`)**, файл снят (`DETACHED` / появилась запись в `request_file_client_detachments`) или сменился `access_epoch`, даёт `STALE_CLAIM` | `NOT_FOUND` / `STALE_CLAIM` |

**Отдельного «подписанного тикета» нет — и это исправление.** Прежние редакции вводили тикет, но нигде не называли, кто его выдаёт: строка `claimRead` требовала «тикет предъявлен», а `authorizeMetadata` его не выдавал. Это была выдуманная сущность. В P05 её нет: `authorizeMetadata` возвращает метаданные, а `claimRead` создаёт допуск с `issue_generation`, сроком и эпохом ([registry.ts:150-174](../apps/api/src/files/file-access/registry.ts#L150)). C-ветвь повторяет эту схему, а аудит раскрытия `P07_READ_CLIENT_FILE` пишет по правилу [04 §6.4](P07-04-CONTRACT.md#64-аудит-чтения-pii).

**Почему claim лучше подписанного тикета.** Claim живёт на сервере, поэтому его отзыв не требует ни хранения токенов, ни их инвалидации: эпох и `fenced_at` читаются под блокировкой при каждом допуске.

**Область claim задаётся явно.** Допуск действителен только при совпадении **всех** компонент:

| Компонента | Что фиксирует | Зачем |
|---|---|---|
| `request_id`, `source_kind` | конкретная заявка и ветвь (`'F'` \| `'C'`) | claim одной заявки не читает файлы другой |
| `file_id` и `publication_id` | конкретный файл и его публикация | claim не переносится на другой файл |
| `reader_identity_id` и `reader_endpoint_id` | аутентифицированный читатель | пересланный claim не работает у другого |
| `access_basis_kind` | `'OWN' \| 'GROUP' \| 'D25_LOCAL' \| 'D25_CROSS'` | различает собственное чтение, D25 (`membership_id IS NULL`) и группу |
| `membership_id`/`membership_version` | период членства читателя (nullable при `OWN`/`D25_*`) | повторное вступление не оживляет claim |
| `binding_id`/`binding_version`, `reader_cross_basis`, `owner_cross_basis` | привязка читателя и межканальные основания обеих сторон | отзыв привязки или `CROSS_CHANNEL_IDENTITY` обесценивает claim |
| `settings_version`, `access_epoch`, `runtime_epoch` | настройки владельца, эпох публикации и эпоха рантайма | скрытие файлов, `DetachRequestFile` и рестарт действуют немедленно |
| `origin_consent_id`, `file_consent_id` | точные `REQUEST_PROCESSING` согласия заявки и загрузки этого файла | отзыв `owner_consent_id` загрузившего участника сразу прерывает поток (`STALE_CLAIM`) без закрытия заявки |
| `purpose`, `expires_at` | `FILE_READ` и срок действия | claim не вечен и не переносится в другое назначение |

**Аудит раскрытия — по единому правилу [04 §6.4](P07-04-CONTRACT.md#64-аудит-чтения-pii).** Точка записи `P07_READ_CLIENT_FILE` (отдельное соединение с `synchronous_commit = on`, до выдачи ответа):

| Событие | Когда пишется аудит |
|---|---|
| Выдача метаданных (`authorizeMetadata`) | до возврата метаданных (и при `ReadClientCard`, если `files` не пуст) |
| Открытие байтового потока (`claimRead`) | при `claimRead`, если метаданные в этом запросе не запрашивались |
| Каждый chunk (`admitRead`) | не пишется отдельно: допуск уже зафиксирован |

**Аудит до выдачи, а не после.** Если писать его после отправки байтов, отказ аудита уже ничего не остановит. Поэтому ошибка записи аудита → `DEPENDENCY_UNAVAILABLE`, и чтение не выполняется.

**Прямое чтение без claim запрещено.** Если реализация захочет отдавать байты «сразу после метаданных», это обойдёт и `admitRead`, и аудит допуска. Единственный путь — три шага выше.

**Ссылка на поведение chunk исправлена.** Уже допущенный chunk завершается, а следующий требует нового допуска — это [`read.ts:215-233`](../apps/api/src/files/file-access/read.ts#L215), а не `registry.ts:215-233`, как было написано.

**Перевыдача права не оживляет старый claim.** Если членство отозвали и вернули, `membership_id` нового периода другой, поэтому claim прежнего периода не подходит — даже когда «право снова есть». Иначе отзыв обходился бы циклом «выйти и вернуться».

**Линеаризация допуска.** Решение «отдавать ли этот chunk» принимается под блокировкой, общей с отзывом права, а не по данным, прочитанным до неё. Иначе отзыв, попавший между проверкой и записью байтов, отдал бы остаток.

**Один уже допущенный chunk — это норма, а не дыра.** В P05 `admitRead` позволяет завершить chunk, допущенный до отзыва ([read.ts:215-233](../apps/api/src/files/file-access/read.ts#L215)): байты уже в сокете, и «отозвать» их нельзя. Контракт это фиксирует честно: отзыв прекращает **следующие** chunk'и, а не текущий. Тест проверяет именно это, а не невозможное.

**Ответы не кешируются.** `Cache-Control: no-store` на метаданных и на байтах: иначе промежуточный кеш отдал бы файл после отзыва права.

**Различие `NOT_FOUND` и `STALE_CLAIM` — по подлинности claim.** Это не деталь протокола, и откладывать её нельзя:

| Ситуация | Ответ | Почему |
|---|---|---|
| Claim подлинный для этого читателя, право отозвано / `fenced_at IS NOT NULL` / `expires_at` истёк / файл снят (`DETACHED`) / `access_epoch` вырос | `STALE_CLAIM` (409) | клиент знает, что claim был, и должен перечитать; скрывать нечего |
| Claim подделан или чужой; либо новый запрос (`authorizeMetadata`/`claimRead`) к снятому/удалённому файлу | `NOT_FOUND` (404) | существование файла не подтверждается |

**`files_visible` — настройка исходной идентичности заявки, а не читателя.** Иначе участник группы мог бы включить себе видимость и увидеть чужие файлы, которые владелец скрыл.

**Режим привязки действует как для любого другого поля.** Если заявка создана в `LOCAL_ONLY`, её файлы не раскрываются чужому endpoint даже внутри группы ([04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа), D19/D24).

**Claim не является правом.** `file_id` в запросе не даёт доступа сам по себе; claim создаётся только после полной проверки и живёт ограниченное время.

### 7.1. Кто видит файлы до создания заявки (Q04c-3)

**Менеджер не видит ничего.** До появления заявки в CRM нет ни карточки, ни файлов: менеджер работает с заявками, а черновик заявкой не является.

**Аналогия с А1.2 — неточная, и её надо уточнить.** В P07-03 менеджер **видит очередь** своего города ([03 §3](P07-03-CONTRACT.md)), но полные данные обращения открываются только после предъявления проверенного кода разговора, с городской проверкой и записью аудита раскрытия. То есть «менеджер не видит» там верно не про список, а про **содержимое**. Здесь положение строже: у черновика нет ни списка, ни очереди, потому что черновик не обращение и в очередь не попадает. Формулировка «как в А1.2» была бы неверной и создавала бы ложное впечатление, что список черновиков менеджеру доступен.

**Администратор видит — но не в этом срезе.** Решение владельца (Q04c-3): менеджер не видит, видит только администратор. Это **продуктовое** решение, и оно записано. Однако операция администратора в 04c **не вводится**, и это надо разделить:

| Что | Где реализуется |
|---|---|
| Данные администратора **обнаружимы**: не стёрты раньше срока, не спрятаны от административного запроса | **04c** — это её обязанность |
| Экран, capability и сама операция чтения администратором | **P07-06** (P07-ADM) |

**Поэтому теста администратора в приёмке 04c быть не может.** Прежняя редакция требовала «`ADMIN` получает метаданные и содержимое, факт открытия в аудите» как тест 04c, но операции, которую этот тест проверяет, в срезе нет. Тест на несуществующую операцию — это либо вечно пропущенный тест, либо тест, который проверяет выдуманную реализацию.

**Что 04c обязана обеспечить вместо этого:**

| Требование | Как проверяется в 04c |
|---|---|
| Непривязанные публикации не стираются раньше 24 часов | тест планировщика (§12) |
| Административный запрос может их найти | данные лежат в `client_file_*` с `identity_id`/`endpoint_id` и состоянием; отдельная операция не нужна |
| Менеджер **не** имеет доступа | отрицательный тест: `MANAGER` получает `NOT_FOUND` |

**Границы доступа администратора, которые 04c фиксирует как требование к P07-06:**

| Условие | Значение |
|---|---|
| Кто | только действующий сотрудник с ролью `ADMIN` ([RBAC:87](../prisma/migrations/20261120000900_rbac/migration.sql#L87)); менеджер и техник — никогда |
| Что | метаданные и содержимое **непривязанных** публикаций; привязанные читаются по обычным правам заявки |
| Когда | в пределах 24 часов из §4.1; после уборки читать нечего |
| След | каждое открытие пишется в аудит: кто, что, когда |

**Чего этот доступ не даёт.** Он не даёт права читать файлы чужих заявок в обход `files_visible`, не даёт видеть переписку и не делает администратора участником группы. Он отвечает ровно на один вопрос: «что человек загрузил и почему это не стало заявкой».

---

## 8. Retention, квоты и удаление

Здесь находится самая опасная точка среза, и прежняя редакция описала её неверно в двух местах.

**Ловушка первая: retention вообще не смотрит на C-таблицы.** Выборка кандидатов работает по F-таблицам, потому что имена таблиц — это константы:

```
T = { intents: 'foundation.file_upload_intents', raw: 'foundation.file_upload_attempts',
      controls: 'foundation.file_privacy_controls', sanitized: 'foundation.file_sanitized_attempts',
      pubs: 'foundation.file_publications', items: 'foundation.file_delete_items' }
```

([db.ts:9-13](../apps/api/src/files/file-privacy/db.ts#L9)). Прежняя редакция говорила «добавить исключение по `request_client_files`» — **этого недостаточно**: C-намерение вообще не попадает в выборку, потому что выборка читает `file_upload_intents`. Следствие обратное тому, что я написал раньше:

| Что происходит без правки | Почему |
|---|---|
| C-файлы **не удаляются никогда** | они не входят в `T.intents`, планировщик их не видит |
| Значит срок из §4.1 не исполняется | «24 часа» остаются словами |
| И нарушается право на удаление | владелец ждёт стирания, а байты лежат |

**Поэтому 04c обязан не «расширить исключение», а ввести планировщик для своей ветви:** отдельная выборка кандидатов по `client_file_intents` (или явная ветвь в общей выборке), собственный проход удаления и собственный срок: непривязанные к `request_client_files` намерения и публикации стираются по истечении `intent.expires_at = intent.created_at + interval '24 hours'` — как для закрытых без подачи черновиков (`EXPIRED`/`CANCELLED`/`REVOKED`), так и для не вошедших в `selected_intent_ids` или не успевших привязаться к `CONSUMED`-черновику до `intent.expires_at`, и для незавершённой догрузки (`request_id IS NOT NULL`). Это не правка одной строки — это второй планировщик.

**Ловушка вторая: удаление — это `UPDATE`, а не `DELETE`.** Состояние удаления живёт в `file_privacy_controls.delete_state` (`OPEN` → `PENDING_LEDGER` → `LEDGERED` → `VERIFY_PENDING` → `CONFIRMED_ABSENT`), и переход выполняется `UPDATE` под блокировкой ([deletion.ts:21-36](../apps/api/src/files/file-privacy/deletion.ts#L21), [:64-65](../apps/api/src/files/file-privacy/deletion.ts#L64)).

Значит **`ON DELETE RESTRICT` на публикацию ничего не останавливает**: строка публикации не удаляется, а помечается. Прежняя редакция предлагала именно этот FK как «обратный backstop», и это была ошибка: backstop не сработал бы ни разу.

**Правильный backstop — состояние, а не ссылка.** Ветвь обязана проверять `delete_state` публикации под той же блокировкой, что и привязка, и **откладывать удаление**, если файл привязан к заявке. Линеаризация: привязка и решение об удалении берут блокировку в одном порядке, поэтому «привязали» и «решили удалить» не могут оба выиграть.

**Необратимое удаление требует перехода ребра, а не его сохранения «как есть».** Прежняя редакция обещала одновременно две несовместимые вещи: §8 запрещал удалять привязанный файл, а §10 обещал стереть байты файла заявки, «сохранив то же ребро». Без явного перехода это противоречие, а не компромисс.

Поэтому у `request_client_files` есть состояние:

| Состояние | Значение | Что разрешено |
|---|---|---|
| `LIVE` | файл привязан и читается | удаление **запрещено**; чтение разрешено по правам |
| `DETACHED` | файл снят с заявки по решению владельца | удаление разрешено; чтение — `NOT_FOUND` |
| `ERASED` | байты стёрты, ребро осталось для аудита | чтение `NOT_FOUND`; строка неизменяема |

Переход `LIVE → DETACHED` — это **действие**, а не следствие срока: файл заявки не стирается по таймеру, пока он привязан. Переход `DETACHED → ERASED` выполняет планировщик. Обратных переходов нет.

**Операция `DetachRequestFile` — авторизованное действие, а не «пометка в базе».** Прежняя редакция вводила `DETACHED`, но не говорила, кто и как его ставит. Без этого переход был бы либо недостижим, либо доступен любому, кто может писать в таблицу.

| Аспект | Требование |
|---|---|
| Кто | исходная идентичность заявки, либо участник группы с `manage_allowed = true` (это изменение заявки, значит право управления, §9) |
| Вход | `requestHandle` (§6.2 контракта 04), `fileId`, `If-Match` композита заявки, `confirm: true`, `Idempotency-Key` (фиксируется в `client_file_command_results` для безопасного replay) |
| Что проверяется | живая привязка; доступ к заявке по [04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа); `manage_allowed` для чужой; для `C`-файла — ребро `request_client_files` в состоянии `LIVE`; для `F`-файла (Q04-15) — строка `request_files` существует и нет записи в `request_file_client_detachments` |
| Действие | Для `C`: `request_client_files` `LIVE → DETACHED` + `client_file_privacy_controls.access_epoch = access_epoch + 1`. Для `F`: `INSERT INTO foundation.request_file_client_detachments` (сама `request_files` и `file_privacy_controls` не меняются!). Для обеих ветвей: выставляется `fenced_at` активным `client_file_access_grants` этого файла **и** операция проходит через двухфазный протокол внешнего журнала отзывов [04 §11.3](P07-04-CONTRACT.md#113-восстановление-и-внешний-журнал-отзывов) (`scope_kind = 'CLIENT_FILE'`, `fence_kind = 'FILE_DETACHED'`), чтобы откат снимка не воскресил снятый файл |
| Порядок | единый 10-шаговый порядок (§5.1): блокировка `FOR UPDATE` до `UPDATE`, поэтому «сняли» и «читаем» не могут оба выиграть |
| Отказ | файла нет, уже снят (`DETACHED`/есть detachment) или нет права → `NOT_FOUND` (при совпадении `Idempotency-Key` и отпечатка в `client_file_command_results` — прежний результат) |
| Версия заявки | **не двигается**: снятие файла не инвалидирует `If-Match` карточки, как и догрузка (§5.1) |
| Аудит | обязателен: кто снял, какой файл, ветвь `F`/`C`, когда |

**Почему нельзя «просто удалить привязанный».** Пока ребро `LIVE`, удаление запрещено — иначе заявка осталась бы со ссылкой на стёртые байты. Снятие делает намерение явным и проверяемым: сначала право и решение, потом байты.

**Что происходит с уже выданным claim при снятии.** `fenced_at` и рост `access_epoch` обесценивают claim немедленно: `admitRead` на следующем chunk отвечает `STALE_CLAIM` (409). Уже допущенный chunk завершается — то же правило, что при отзыве права (§7).

**Журнал и восстановление обязательны.** У F-ветви есть ledger (`ledger_seq`, `ledger_hash`) и восстановление; C-ветвь без них и без `CLIENT_FILE`/`FILE_DETACHED` во внешнем журнале [04 §11.3](P07-04-CONTRACT.md#113-восстановление-и-внешний-журнал-отзывов) не отличит «удалено/снято» от «потеряно» при откате снимка до прогона воркера удаления.

**Восстановление обязано применять удаления и снятия, случившиеся ПОСЛЕ снимка.** Это исправление: прежняя редакция защищала только `CONFIRMED_ABSENT`, уже попавший в снимок, — а самый опасный случай обратный:

| Ситуация | Что обязано произойти |
|---|---|
| Файл был жив в снимке, удалён после | восстановление **не воскрешает** его: независимый ledger и head читаются **до** открытия чтения, и удаление применяется |
| Файл был снят (`DetachRequestFile`) после снимка, но воркер ещё не стёр байты | внешний журнал [04 §11.3](P07-04-CONTRACT.md#113-восстановление-и-внешний-журнал-отзывов) (`CLIENT_FILE`/`FILE_DETACHED`) для `C` принудительно переводит `request_client_files` в `DETACHED` и поднимает `client_file_privacy_controls.access_epoch`, а для `F` гарантирует запись в `request_file_client_detachments` (`detach_source = 'FENCE_RESTORED'`) до открытия чтения |
| Файл был удалён в снимке | не воскрешается (как и раньше) |
| Право отозвано после снимка | доступ не возвращается: сверка внешнего журнала [04 §11.3](P07-04-CONTRACT.md#113-восстановление-и-внешний-журнал-отзывов) + `access_epoch` из ledger выше снимка |

**Порядок обязателен:** сначала читается внешний ledger и определяется high-watermark, затем применяются удаления, и **только потом** открывается чтение. Иначе окно между восстановлением и применением ledger отдало бы удалённые файлы.

**Квоты считаются по идентичности, а не по сессии.** `max_owner_bytes` и `max_owner_files` применяются к сумме действующих C-намерений идентичности. Смена endpoint не обнуляет квоту: иначе лимит обходится переподключением.

### 8.1. Лимиты и допустимые типы (Q04c-5)

Лимиты берутся действующие, но **типы — не один набор, а два**, и их нельзя смешивать. Прежняя редакция говорила «лимиты P05 без изменения» и этим скрывала расхождение:

| Этап | Допустимые типы | Источник |
|---|---|---|
| Регистрация намерения | `application/pdf`, `image/jpeg`, `image/png`, `image/webp` | [014:131-137](../prisma/migrations/20261121000500_file_upload_reservations/migration.sql#L131) |
| Очищенный (публикуемый) файл | только `image/jpeg`, `image/png`, `image/webp` | [016:94](../prisma/migrations/20261122000200_file_processing_access/migration.sql#L94) |

**Что это значит практически:** PDF можно загрузить, но опубликовать нельзя — обработка выдаёт только изображения. Если C-ветвь скопирует список регистрации и объявит его списком публикации, клиент загрузит PDF, получит `READY`-обещание и упрётся в отказ на публикации.

**Поэтому 04c обязана различать три вещи и записать их явно:**

1. **`allowed_mime_types`** — что принимается на регистрации (из политики, включая PDF).
2. **`publishable_mime_types`** — что может стать файлом заявки (только изображения).
3. **Поведение при отказе на публикации** — в `client_file_intents` / `client_file_sanitized` фиксируется терминальное состояние `REJECTED`, файл не становится публикацией, **освобождает логическую квоту** `max_owner_files` / `max_owner_bytes` (и очищается планировщиком), а черновик продолжает жить; клиент видит отказ по конкретному файлу, а не по всей подаче.

**Размер и число — по владельцу, а не по заявке.** `max_owner_bytes` и `max_owner_files` считаются по идентичности; `max_file_bytes` — по файлу. Отдельного лимита «на заявку» в политике нет, и 04c его не изобретает.

**Что делать, если к моменту создания заявки часть файлов ещё не `READY`.** Заявка создаётся, привязываются только готовые публикации; остальные доходят позже и привязываются тем же путём, что догрузка (§5.1). Подача **не блокируется** ожиданием обработки — иначе медленная проверка файла останавливала бы создание заявки.

---

## 9. Согласия при групповой загрузке

Если файл к **чужой** заявке добавляет участник группы, его endpoint и его согласие — **другие**, чем у исходной идентичности. 04c обязан различать два основания и не смешивать их:

| Основание | Чьё | Что доказывает |
|---|---|---|
| `owner_consent_id` | того, кто загружает | его `REQUEST_PROCESSING` на обработку того, что он приложил |
| Право исполнителя | того, кто загружает | действующее членство и `manage_allowed` исходной идентичности ([04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа)) |

**Чужое согласие не занимается и не переносится.** Загрузка участником не делает его владельцем заявки, не меняет `request_channel_origins.identity_id` и не даёт ему права читать чужие файлы сверх настроек владельца. Согласие исходной идентичности на обработку её заявки остаётся её собственным и не подменяется согласием загружающего.

**Проверка — по фактическому загружающему.** `owner_consent_id` всегда принадлежит тому, кто загружает; если участник группы загружает файл, его собственное `REQUEST_PROCESSING`-согласие обязано существовать. Отсутствие собственного согласия — отказ, а не «заимствование» согласия владельца.

**`manage_allowed` проверяется, и прежняя редакция этого раздела была неправа.** Я утверждал, что загрузка — «не команда, а добавление материала», и на этом основании убрал проверку. Это неверно по трём основаниям:

1. **Принятый контракт 04 прямо относит передачу материалов к командам 04c.** §6.5 п. 9 требует `manage_allowed` для чужой заявки: «право исполнителя проверяется по `manage_allowed` и шагу 4 §5.2» ([04:775](P07-04-CONTRACT.md#L775)).
2. **Догрузка изменяет заявку.** Она создаёт новое файловое ребро — то есть меняет состав данных заявки, а не только читает их.
3. **Спецификация описывает `manage_allowed` как право на действия.** «При выключении другим участникам остаётся просмотр… при включении доступны допустимые команды» ([SPEC:37](P07-04-SPEC.md#L37)), и передача материалов входит в действия, а не в просмотр.

Поэтому для чужой заявки проверяются **все три** условия:

| Что | Условие |
|---|---|
| Доступ к заявке | действующее членство и шаги 1–5 §5.2 контракта 04 |
| **Право управления** | `manage_allowed = true` у **исходной** идентичности заявки ([04 §5.2](P07-04-CONTRACT.md#52-единое-основание-доступа) шаг 6) |
| Собственное согласие загружающего | `REQUEST_PROCESSING`, `GIVEN`, не перекрытое |
| Своя живая привязка | `endpoint_bindings.state='ACTIVE'`, endpoint и connection `ACTIVE` |

**Собственная загрузка `manage_allowed` не требует.** Владелец заявки распоряжается своей заявкой без чужого разрешения; шаг 6 §5.2 применяется к чужой заявке.

**Чего это не разрешает — и что происходит при отзыве `owner_consent_id`.** Участник с `manage_allowed` не получает права читать файлы сверх `files_visible` владельца и не становится владельцем заявки. Он добавляет **свой** материал под **своё** согласие; чужое согласие не занимается. Если загрузивший участник позже отзывает своё `REQUEST_PROCESSING` согласие (`owner_consent_id`), правовое основание выдачи именно этого файла исчезает: (1) файл немедленно исключается из `ClientProjection.files` для всех читателей (включая владельца заявки), а `authorizeMetadata`/`claimRead` возвращают `404 NOT_FOUND`; (2) в той же транзакции отзыва под `p07_identity_lock_key` активные `client_file_access_grants` с `origin_consent_id = $consent_id OR file_consent_id = $consent_id` помечаются `fenced_at = coalesce(fenced_at, clock_timestamp())`; (3) уже открытый поток завершает текущий допущенный chunk, а следующий вызов `admitRead` отклоняется с `409 STALE_CLAIM` (§7); сама заявка и файлы других участников с действующими согласиями остаются доступными.

---

## 10. Проект DDL

Таблицы C-ветви. Имена и состав — предмет этого контракта; точный DDL пишется в миграции 037 и проходит отдельный аудит.

**Прежняя редакция перечисляла таблицы слишком общо и этим скрывала дыры.** Здесь названы и сами таблицы, и **точные связи**, без которых ограничение нечего проверить.

| Таблица | Назначение | Ключевые ограничения и связи |
|---|---|---|
| `client_intake_draft` | черновик подачи: владелец, основание, срок | `UNIQUE(endpoint_id, idempotency_key)`; `identity_id`, `endpoint_id`, `binding_id`, `consent_id`, `proof_id`, `fingerprint_key_id`, `fingerprint`, `selected_intent_ids uuid[]`, `created_binding`; `state IN ('OPEN','CONSUMED','EXPIRED','CANCELLED','REVOKED')`, `close_reason`, `consumed_at`, `closed_at`; `consumed_by_request_id` с `UNIQUE` |
| `client_file_intents` | намерение загрузки | `UNIQUE(draft_id, idempotency_key) WHERE draft_id IS NOT NULL` и `UNIQUE(request_id, owner_endpoint_id, idempotency_key) WHERE request_id IS NOT NULL`; **ровно один контекст** (§5.1); терминальное состояние `REJECTED` освобождает квоту |
| `client_file_attempts` | попытка загрузки: объект, байты, состояние | `owner_identity_id NOT NULL`, `owner_endpoint_id NOT NULL`; контекст наследуется от намерения |
| `client_file_quarantine_objects` | привязка сырой попытки к карантину | `UNIQUE(attempt_id)`; связывает `client_file_attempts (VERIFIED)` → `client_file_sanitized` → `client_file_publications` |
| `client_file_sanitized` | результат обработки | ровно одна принятая попытка на намерение; **mime ограничен изображениями** (§8.1) |
| `client_file_publications` | допущенный файл: `file_id`, mime, размер, sha256 | `UNIQUE(file_id)` |
| `request_client_files` | привязка C-файла к заявке | `PRIMARY KEY(request_id, file_id)`, `UNIQUE(file_id)`; `state IN ('LIVE','DETACHED','ERASED')`; **составной FK** на публикацию и намерение |
| `request_file_client_detachments` | снятие веб-файлов (`F` из `03a`/`03b`) клиентом канала (Q04-15) | `PRIMARY KEY(request_id, file_id)`, `FOREIGN KEY (request_id, file_id) REFERENCES foundation.request_files(request_id, file_id) ON DELETE RESTRICT`, `detach_source IN ('CLIENT_COMMAND','FENCE_RESTORED')`, nullable при `'FENCE_RESTORED'` `detached_by_identity_id`, `detached_by_endpoint_id`, `receipt_id` (`CHECK ((detach_source = 'CLIENT_COMMAND' AND detached_by_identity_id IS NOT NULL AND detached_by_endpoint_id IS NOT NULL AND receipt_id IS NOT NULL) OR (detach_source = 'FENCE_RESTORED' AND detached_by_identity_id IS NULL AND detached_by_endpoint_id IS NULL AND receipt_id IS NULL))`), `detached_at`; **append-only**, саму `request_files` не меняет |
| `client_file_privacy_controls` | состояние удаления, удержание, ledger | переход только вперёд (`delete_shape_check` не требует `access_epoch = 1` при `delete_state = 'OPEN'`, т.к. `DetachRequestFile` поднимает `access_epoch`); `ledger_seq`/`ledger_hash` для восстановления |
| `client_file_delete_items` | граф удаляемых объектов (`RAW` + `SANITIZED`) | `PRIMARY KEY (event_id, intent_id, attempt_kind, attempt_id)`; используется для `delete_graph_sha256` в ledger |
| `client_file_access_grants` | durable-допуск чтения и его полная область | `PK(claim_id)`; `source_kind IN ('F','C')`, `access_basis_kind`, nullable `membership_id`/`membership_version`, `reader_cross_basis`, `owner_cross_basis`, `origin_consent_id`, `file_consent_id` (FK на `consent_records(id)`), `runtime_epoch`, неизменяемый `issue_generation`, `fenced_at`, `expires_at`, `settled_at`; квота Q04-16: `UNIQUE(publication_id, reader_identity_id) WHERE settled_at IS NULL` |
| `client_file_command_results` | журнал идемпотентности клиентских файловых команд (`DetachRequestFile`) | `PRIMARY KEY (operation, actor_scope, key_digest)` с `fingerprint` и `audit_id` |

Дополнительно C-ветвь использует существующую таблицу `foundation.file_runtime_epochs` (шаг 0 блокировок, `FOR SHARE`, и определение смены `runtime_epoch` при рестарте).

**Связи строятся по фактическим колонкам, а не по желаемым.** Прежняя редакция предлагала `(consent_id, identity_id, endpoint_id)` — такой ключ невозможен: у `consent_records` **нет** `identity_id`, канальное согласие хранит `channel_endpoint_id` ([026:19](../prisma/migrations/20261201000200_p07_channel_consent/migration.sql#L19)), а `session_id` обнуляется для канального источника ([026:28-30](../prisma/migrations/20261201000200_p07_channel_consent/migration.sql#L28)). Кроме того, составной FK требует **существующего уникального ключа** на цели, а у `consent_records` его нет.

Поэтому связи разделяются на FK там, где цель реальна, и **guard** там, где её нет:

| Что связывается | Как именно | Почему так |
|---|---|---|
| черновик → привязка | **составной FK `(binding_id, endpoint_id) REFERENCES foundation.endpoint_bindings(id, endpoint_id)`** + `BEFORE INSERT` guard на `identity_id` и `state = 'ACTIVE'` | уникальный ключ `endpoint_bindings_id_endpoint_key UNIQUE (id, endpoint_id)` реально существует в [032:48-49](../prisma/migrations/20261202000100_p07_identity_continuations/migration.sql#L48) |
| черновик → согласие | FK `consent_id` → `consent_records(id)` **плюс** guard: `source='CHANNEL'`, `purpose='REQUEST_PROCESSING'`, `channel_endpoint_id = draft.endpoint_id` | `identity_id` в согласии нет, а тройки для составного FK нет |
| черновик → тот же субъект | guard: `endpoint_bindings.identity_id = draft.identity_id` под блокировкой | это инвариант, а не ссылка |
| публикация → намерение | FK `(intent_id, draft_id)` на `client_file_intents` с уникальным ключом **этой** таблицы (он у нас есть) | цель реальна, потому что таблица наша |
| привязка → заявка | FK `request_id` на `requests(id)`; `file_id` на `client_file_publications(file_id)` | обе цели существуют |
| привязка → состояние удаления | проверка `delete_state` под блокировкой | `ON DELETE RESTRICT` не работает: удаление — это `UPDATE` (§8) |

**Правило, которое надо соблюдать при реализации:** если для составного FK нет уникального ключа на цели, а добавлять его в чужую таблицу запрещено (§11), то связь обеспечивается **guard'ом под блокировкой**, а не «FK, который выглядит правильным». Молчаливо неработающий FK хуже его отсутствия.

**Область claim хранится целиком, а не тремя колонками.** C-ветвь хранит область явно, в `client_file_access_grants`:

| Колонка | Зачем |
|---|---|
| `claim_id` | идентификатор допуска |
| `request_id`, `source_kind`, `file_id`, `publication_id` | что именно читается (`'F'` или `'C'`) |
| `reader_identity_id`, `reader_endpoint_id` | кто читает |
| `access_basis_kind` | `'OWN' \| 'GROUP' \| 'D25_LOCAL' \| 'D25_CROSS'` |
| `membership_id`, `membership_version` | при каком периоде членства выдан (nullable при `OWN`/`D25_*`, `CHECK ((access_basis_kind = 'GROUP') = (membership_id IS NOT NULL AND membership_version IS NOT NULL))`) |
| `binding_id`, `binding_version`, `reader_cross_basis`, `owner_cross_basis` | при какой привязке и каких межканальных основаниях |
| `settings_version`, `access_epoch`, `runtime_epoch` | настройки владельца, эпох публикации и эпоха рантайма |
| `origin_consent_id`, `file_consent_id` | точные `REQUEST_PROCESSING` согласия заявки и файла (`NOT NULL`, FK на `consent_records(id)`) |
| `purpose` | `FILE_READ` |
| `issue_generation`, `expires_at`, `settled_at` | неизменяемый generation выдачи, срок и завершение |
| `fenced_at`, `settle_reason` | немедленный отзыв (`fenced_at`) и штатное/подтверждённое закрытие (`CLOSED` \| `FENCED_ACK` \| `EPOCH_DRAINED`) |

**Квота потоков в группе (Q04-16).** Вместо «1 поток на всю публикацию» действует по-участниковый лимит:
- частичный уникальный индекс `UNIQUE (publication_id, reader_identity_id) WHERE settled_at IS NULL` (не более `1` активного потока на файл у одного читателя);
- потолок одновременных потоков на одну публикацию в группе (например `<= 8`) и на одного читателя, проверяемый под блокировкой при `claimRead`.
Стирание байтов удаляемого C-файла по-прежнему ждёт `settled_at IS NOT NULL` по **всем** допускам этой публикации.

**Устранение самоблокировки ACK при fencing (исправление протокола `generation`).** В прошлой редакции предлагалось увеличивать `generation` на строке `claim_id` и требовать от держателя ACK с новым `generation`, что делало освобождение живого держателя невозможным. Теперь `issue_generation` (выданный при `claimRead`) на строке `claim_id` **неизменяем**, а отзыв проставляет `fenced_at = clock_timestamp()`. Следующий `admitRead` видит `fenced_at IS NOT NULL` и немедленно отвечает `409 STALE_CLAIM`, а штатный `releaseReadClaim` от держателя предъявляет `(claim_id, issue_generation)` и всегда успешно проставляет `settled_at = clock_timestamp()`, освобождая слот. При рестарте процесса с инкрементом `foundation.file_runtime_epochs.epoch` незакрытые слоты прежних эпох (`runtime_epoch < current_epoch`) закрываются процедурой fenced-drain со статусом `EPOCH_DRAINED` (внешний «реестр процессов» не требуется).

**Append-only — про `DELETE`/`TRUNCATE`, и этого мало.** Statement-триггеры `DELETE`/`TRUNCATE` (D66) запрещают стирание строк, но **не запрещают `UPDATE`**: владелец таблицы или migrator может переписать любую строку. Поэтому для каждой таблицы, которая должна быть неизменяемой, нужен **отдельный `UPDATE`-guard**, а не только append-only:

| Таблица | Что запрещено менять |
|---|---|
| `client_file_attempts`, `client_file_sanitized`, `client_file_publications` | всё, кроме колонок перехода состояния, и только вперёд |
| `client_intake_draft` | `identity_id`, `endpoint_id`, `binding_id`, `consent_id`, `proof_id`, `created_at` |
| `request_client_files` | `request_id`, `file_id` (привязка не переписывается) |
| `request_file_client_detachments` | полный запрет `UPDATE`/`DELETE`/`TRUNCATE` (строго append-only) |
| `client_file_privacy_controls` | переход только по разрешённой цепочке состояний |

**ACL runtime.** Строго поколоночные гранты, без каких-либо табличных `GRANT` (даже `GRANT SELECT ON <table>` запрещён `probeP07Catalog` — `has_table_privilege` обязан быть `false` для всех `P07_TABLES`!): `SELECT(col1, col2, ...)` на перечисленные колонки, `INSERT(col1, ...)`, `UPDATE(...)` только на колонки перехода состояния, и обязательный `DO $$` блок самопроверки `has_table_privilege = false` в конце миграции `037` (`20261204000200_p07_client_files`). `DELETE` не выдаётся ни одной таблице.

---

## 11. Миграция 037 и физический порядок

`037` — **документальный** номер, а не имя каталога; правило то же, что для 036 ([04 §7.0](P07-04-CONTRACT.md#70-порядок-миграций-документальный-номер-и-физический-префикс)). Реальный каталог получает следующий хронологический префикс после уже применённых.

**Зависимости.** 04c требует 04a (группы и членство) и 04b (handle и карточка); от 035 не зависит и не конфликтует с ним, потому что не трогает `request_files`.

**Порядок и изоляция: поддерживается один, как решено в §6.**

| Сценарий | Статус |
|---|---|
| `03a → 03b → 04a → 04b → 04c` | **поддерживаемый и единственный для приёмки** (§6) |
| 04c раньше 035 или 03 | отладочный запуск, приёмкой не является |
| 04c после 035 | входит в поддерживаемый порядок, если 035 уже применена |

**Правило, которое делает это безопасным.** Миграция 04c создаёт только свои таблицы, функции и триггеры. Она **не** правит `request_files`, `file_upload_intents`, `file_upload_attempts`, `file_publications`, `file_privacy_controls`, `request_channel_origins` и не меняет ни одного объекта 024/034/035.

**Одна транзакция.** Как в 033 и 036: явные `BEGIN;` … `COMMIT;`, потому что Prisma PostgreSQL-миграции не оборачивает автоматически, а `deploy.mjs` выполняет обычный `prisma migrate deploy`. Частично применённой 037 быть не может.

**Профиль: пины пересчитываются, профиль один.** Формы `request_files` 04c не меняет (§6), но `probeP07Catalog` измеряет **фактический набор** объектов, поэтому:

- `P07_TABLES` и `P07_FUNCTIONS` пополняются таблицами и функциями 04c;
- `P07_PHYSICAL_CONTRACT_DIGEST` и `P07_HISTORY_MANIFEST_DIGEST` **пересчитываются** и фиксируются в том же коммите;
- `P07_EXPECTED_MIGRATION_COUNT` растёт на число добавленных каталогов;
- **профиль один**, потому что порядок один (§6). Двух профилей этот срез не вводит; если позже понадобится поддерживать «04 без 03», это отдельное решение с отдельным профилем.

**Что именно возвращает каталог.** `probeP07Catalog` — это `Promise<boolean>` ([p07-profile-catalog.ts:154](../apps/api/src/infrastructure/database/p07-profile-catalog.ts#L154)); метку `S3`/`DRIFTED` формирует `probeAttachmentInterlock` ([authorization.ts:646](../apps/api/src/files/file-lifecycle/authorization.ts#L646)). Критерий приёмки: **каталог `true`** и, как следствие, проба `S3`.

**Восстановление: C-ветвь в существующем restore не участвует.** Инвентарь восстановления — фиксированный список F-таблиц ([inventory.ts:10-14](../apps/api/src/files/file-restore/inventory.ts#L10)), а `manifestSourceSchemaProfile` принимает только `S0`–`S3` ([rescrub.ts:63-70](../apps/api/src/files/file-restore/rescrub.ts#L63)) и на другом профиле падает с «Unreviewed schema profile».

Следствия для 04c:

1. **Существующий restore не восстановит C-таблицы** и не прочитает снимок схемы 037: профиль не пройдёт проверку.
2. Поэтому 04c обязана **ввести собственный инвентарь и собственную голову профиля**, а не «подключиться» к существующему.
3. `access_epoch` и ledger должны быть частью инвентаря: без них «восстановлено» и «отозвано» неразличимы.
4. **Полнота журнала доказывается до открытия чтения.** Восстановление обязано: прочитать внешний ledger и его head, **доказать непрерывность** (`ledger_seq` без пропусков, `ledger_hash` сходится) до доверенной конечной позиции, применить все удаления и отзывы, и только потом открыть чтение.
5. **Недоступный или неполный журнал закрывает чтение, а не открывает его.** Если ledger недоступен, head не подтверждён или есть разрыв в `ledger_seq`, сервис отвечает `DEPENDENCY_UNAVAILABLE` и **не выдаёт ни одного файла**. Открыть чтение «пока журнал не пришёл» значило бы вернуть удалённое.

---

## 12. Тесты

Минимальный набор, без которого срез не принимается:

| Тест | Что доказывает |
|---|---|
| Гонка отзыва и выдачи | отзыв между claim и chunk даёт `STALE_CLAIM`; уже допущенный chunk завершается, следующий — нет (§7) |
| **Повторное вступление не оживляет claim** | вышел и вернулся — claim прежнего периода отклонён, потому что `membership_id` другой (§7) |
| **`STALE_CLAIM` против `NOT_FOUND`** | подлинный claim с отозванным правом → 409; подделанный или чужой → 404 (§7) |
| Файл без согласия | намерение без действующего `REQUEST_PROCESSING` отклоняется |
| Чужой endpoint | файл чужой заявки не читается при `LOCAL_ONLY` и при `files_visible=false` |
| Файл из карантина | неопубликованный материал не попадает в `files` карточки |
| Осиротевшая публикация | публикация без заявки не становится файлом задним числом |
| **Планировщик C-ветви** | C-намерение **попадает** в выборку кандидатов (в отличие от F-таблиц) и стирается по сроку; §8 |
| **Привязанный файл не удаляется** | `delete_state` публикации при живой привязке не переходит в удаление; линеаризация «привязали ↔ решили удалить»; §8 |
| **PDF не публикуется** | загрузка PDF проходит регистрацию и отклоняется на публикации с понятной ошибкой по файлу; §8.1 |
| **Часть файлов не готова** | заявка создаётся, привязаны только `READY`; остальные догоняют тем же путём в пределах `intent.created_at + 24h` **даже после истечения `draft.expires_at`** (при подаче на 23:56 и завершении обработки на 24:05 `bind` успешен; после `intent.created_at + 24h` — `NOT_FOUND` и уборка); §4, §5.1, §8.1 |
| **Отзыв `owner_consent_id` загрузившего участника** | участник Б загружает файл `F_Б` в заявку А под согласием `C_Б`; при отзыве `C_Б` между фрагментами потока следующий `admitRead` отвечает `409 STALE_CLAIM`, повторные `authorizeMetadata`/`claimRead` по `F_Б` дают `404 NOT_FOUND`, `F_Б` скрыт из `ClientProjection.files`, а сама заявка А и файлы А остаются доступны; §7, §9 |
| Проба P05 | `probeP07Catalog` возвращает `true`, `probeAttachmentInterlock` отвечает `S3`, `request_client_files` невидима, пины совпадают; §6 |
| **Восстановление не воскрешает удалённое** | удаление, случившееся **после** снимка, применяется из ledger до открытия чтения; §8 |
| **Профиль 037** | снимок схемы 037 проходит проверку профиля, а не падает с «Unreviewed schema profile»; §11 |
| Групповая загрузка | участник с `manage_allowed` загружает под своим согласием; без `manage_allowed` — отказ; чужое согласие не занимается; §9 |
| **Жизненный цикл черновика** | `OPEN → CONSUMED/EXPIRED/CANCELLED/REVOKED`; гонка уборки с подачей даёт ровно одного победителя; §4 |
| **Перепривязка после уборки** | уборка отзывает привязку с `PRESUBMIT_EXPIRED`; человек привязывается заново обычным доказательством; отзыв по серьёзной причине по-прежнему блокирует; версия = `max+1` под блокировкой endpoint'а; §4.2 |
| **Уборка не ломает живую заявку** | `D1` создал привязку, `D2` по ней создал заявку; истечение `D1` привязку **не** отзывает; §4.1 |
| **Гонка уборки с подачей** | `D2` коммитит `request_channel_origins` одновременно с уборкой: либо уборка видит origin и не отзывает, либо `D2` видит отозванное основание и получает `NOT_FOUND`; промежуточного исхода нет; §4.1 |
| **Уборка не трогает обычную привязку** | активная привязка без черновиков и заявок, но созданная не подачей (`created_binding` нет ни у одного черновика), **не отзывается**; §4.1 |
| **Версия уникальна по endpoint'у** | после уборки A2 выбирает **другую** идентичность: версия `max+1` по endpoint'у, а не `1`; старый токен `1` не совпадает; §4.2 |
| **Версия в ответе равна БД** | `CONTINUED`, `CREATED` и изолированный результат возвращают фактическую версию, а не литерал `1`; §4.2 |
| **Изоляция Б3/Б4 берёт версию из выделителя** | `createIsolation` не вставляет `1` литералом и возвращает версию; после уборки изолированная привязка получает `max+1`; §4.2 |
| **A2 после уборки проходит, `D2` — нет** | A2 без черновика создаёт новую привязку с `max+1`; черновик, закреплённый за отозванной привязкой, получает `NOT_FOUND`; §4.1 |
| **Обратный порядок уборки** | `D1` истёк при открытом `D2`, затем истёк `D2` — привязка отозвана ровно один раз, хотя у `D2` `created_binding=false`; §4.1 |
| **Аудит до выдачи** | без записи аудита допуск не выдаётся; байтовый поток без `claimRead` невозможен; §7 |
| **Исторический отпечаток не ломается** | подача без черновика использует прежнюю формулу байт в байт, законный повтор старой команды остаётся повтором; §4 |
| **Черновик: срок, деактивация, идемпотентность** | повтор с тем же ключом даёт тот же `draftId`; по истечении 24 часов черновик закрыт, файлы стёрты, **привязка деактивирована как решил владелец**, в аудите `PRESUBMIT_EXPIRED`; §4.1 |
| **`submitChannel` с черновиком и без** | одинаковый результат, одна идентичность; при подаче с `draftId` зарезервированный `proof_id` (`INTAKE_DRAFT`) штатно переходит в `CONSUMED` с тем же `consumed_by_request_id` (`037` `channel_proofs_consumption_guard` + `client_intake_draft_consume_final_guard`), а сторонний вызов или другая заявка не могут переиспользовать `proof_id`; после смены номера Г3 на открытом черновике → `CHANNEL_PROOF_REQUIRED`; повтор с другим набором файлов → `IDEMPOTENCY_KEY_REUSED`; повтор того же черновика с новым ключом → отказ по однократности; **подача без черновика → прежний отпечаток и прежнее поведение**; попытка переписать `consumed_by_request_id` → отказ guard'а; §4 |
| **Менеджер не видит** | до создания заявки `MANAGER` получает `NOT_FOUND`; операция администратора принадлежит P07-06 и здесь не тестируется; §7.1 |
| **Права при bind** | отзыв `manage_allowed` или согласия во время обработки даёт отказ на bind, файл не привязывается; §5.1 |
| **`DetachRequestFile`** | снятие требует права и `If-Match`; claim обесценивается, следующий chunk — `STALE_CLAIM`; §8 |
| **Fencing через `fenced_at` требует ACK или смены эпохи** | `fenced_at` закрывает будущие chunk (`409 STALE_CLAIM`), но текущий допущенный отдаётся до ACK с неизменяемым `issue_generation` либо смены `runtime_epoch` (`EPOCH_DRAINED`); без них — `ACCESS_LIMIT`; §7, §10 |
| **Журнал недоступен — чтение закрыто** | без подтверждённого ledger head сервис отвечает `DEPENDENCY_UNAVAILABLE` и не отдаёт файлов; §11 |
| **Догрузка не двигает версию** | после добавления файла `requests.row_version` неизменен, конкурентная команда не падает с `PRECONDITION_FAILED`; §5.1 |
| **Append-only — не только `DELETE`** | `UPDATE` защищённых колонок отклоняется, а не проходит молча; §10 |

Тест планировщика — обязательный: без него «24 часа» не исполняются вообще, потому что C-намерения не попадают в существующую выборку. Тест привязанного файла — тоже: без него `UPDATE`-удаление стирает живой файл.

---

## 13. Решения владельца по открытым вопросам

**Пять вопросов закрыты владельцем 02.12.2026.** Решения приведены **как приняты**; ни одно не переоткрыто и не изменено. Там, где проверка по коду выявила последствие, оно вынесено отдельным вопросом, а не исправлено самовольно.

**Один из них — Q04c-1 — требовал правки 02.** Владелец выбрал вариант A (Q04c-7), и правка согласована: `everBound` перестаёт считать строки, отозванные уборкой черновика (§4.2). Открытых вопросов не осталось; остаётся зависимость выката — правка 02 идёт не позже 04c.

| ID | Вопрос | Решение владельца |
|---|---|---|
| **Q04c-1** | Что делать с тем, кто загрузил файлы, но не отправил заявку | **Срок 24 часа**, затем уборка: файлы стираются, **привязка деактивируется**, след в аудите (§4.1) |
| **Q04c-2** | Срок хранения непривязанной публикации | **Равен сроку Q04c-1** — 24 часа |
| **Q04c-3** | Видит ли менеджер файлы до создания заявки | **Менеджер не видит; видит только администратор.** Операция администратора принадлежит **P07-06**; 04c только делает данные обнаружимыми (§7.1) |
| **Q04c-4** | Догрузка к созданной заявке | **Разрешена**; контекст — заявка, а не черновик (§5.1) |
| **Q04c-5** | Предельные размер и число файлов | **Действующие лимиты P05**; типы различаются: PDF принимается на регистрации и не публикуется (§8.1) |

**Вопросы, возникшие из проверки.**

| ID | Вопрос | Статус |
|---|---|---|
| **Q04c-6** | Достаточно ли 24 часов для черновика | **Оставлено 24 часа** как параметр среза; человек, отвлёкшийся на сутки, теряет файлы. Срок меняется настройкой, а не архитектурой, поэтому вопрос не блокирует код |
| **Q04c-7** | Деактивация привязки после уборки несовместима с 02 | **Решено владельцем 02.12.2026: вариант A.** Привязка деактивируется с причиной `PRESUBMIT_EXPIRED`, перепривязка разрешается через обычное доказательство номера. Требуется узкая правка `everBound` в 02 — точный предикат и порядок выката в §4.2 |
| **Q04-15** | Открепление старых веб-файлов (`F` из `03a`/`03b`) из бота | **Решено владельцем 03.12.2026:** разрешено в `04c` через отдельную append-only таблицу `request_file_client_detachments` и `fenced_at` без изменения `request_files` и `file_privacy_controls` (`access_epoch` повышается только для `C`-файлов в `client_file_privacy_controls`) |
| **Q04-16** | Лимит одновременных потоков чтения файла в группе | **Решено владельцем 03.12.2026:** `1` активный поток на пару `(publication_id, reader_identity_id)` + общий потолок на публикацию/читателя (`client_file_access_grants`) |

**Q04c-7 закрыт, и это не «решено на словах».** Правка 02 описана до уровня SQL-предиката, названа причина отзыва, разобран смешанный случай (сначала серьёзный отзыв, потом уборка — перепривязка остаётся запрещённой) и зафиксирован несимметричный порядок выката: правка 02 идёт **не позже** 04c, иначе первая уборка блокирует человека навсегда.

---

## 14. Что этот документ не решает

- Точный DDL и имена ограничений — пишутся в миграции 037 и проходят отдельный аудит.
- Точные тексты ошибок и их коды — согласуются с [04 §9](P07-04-CONTRACT.md#9-коды-отказа) при реализации.
- Формат прогресса загрузки и поведение интерфейса — вне контракта.
- Перенос уже принятых P05-хранилищ на переключаемый бэкенд — отдельный подэтап **P07-STORE** ([план P07](P07-PLAN.md)), а не часть 04c.

**Что снято с «отложенного» и должно быть спроектировано сейчас.** Прежняя редакция откладывала слишком много; после проверки видно, что часть этого — не деталь реализации, а условие работоспособности:

| Тема | Почему нельзя откладывать |
|---|---|
| Схема claim и его область (§7) | без точной области «выйти и вернуться» обходит отзыв |
| Жизненный цикл черновика (§3, §4.1) | без него нет ни идемпотентности, ни точного срока |
| Планировщик удаления C-ветви (§8) | без него срок не исполняется вообще |
| Ledger и восстановление (§8, §11) | без них «удалено» и «потеряно» неразличимы |
| Инвентарь восстановления и голова профиля (§11) | существующий restore C-таблицы не видит и на профиле 037 падает |
