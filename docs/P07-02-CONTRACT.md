# P07-02 — контракт реализации: продолжение истории и изоляция

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [ядро контракта](P07-CORE-CONTRACT.md), [спецификация 02](P07-02-SPEC.md), [сценарии Б1–Б4, Г3](P07-SCENARIOS.md), [контракт идентичности](P07-IDENTITY.md), [план](P07-PLAN.md#L34).

Документ описывает срезы **02a** и **02b** и не переопределяет ядро: идентичность, доказательство, согласие, актор `C`, идемпотентность, статусы, видимость, коды отказа, активность и порядок миграций берутся из [P07-CORE-CONTRACT](P07-CORE-CONTRACT.md) (§1, §2, §7, §10, §11, §12) и здесь только уточняются в части, которой в ядре нет.

**Граница документа.** Это проектный контракт, не реализация. Ни одна таблица, функция, грант или проверка отсюда не создана. Миграции 001–024 не переписываются; изменения только добавочные к 025–030 ядра.

## 1. Статус и область

| Что | Источник | Роль 02 |
|---|---|---|
| Идентичность, периоды владения номером, привязки endpoint, доказательство, активность, идемпотентность по `principal` | ядро §1, §2, §7.1, §10; [effects.ts:18](../apps/api/src/requests/intake/effects.ts#L18), [:26-29](../apps/api/src/requests/intake/effects.ts#L26) | Используется как есть |
| Коды отказа | ядро §11 | Используется как есть; новых кодов 02 не вводит |
| Решения Б2/Б3/Б4 | **нет в ядре** | Вводит 02a: журнал решений, фиксация перевыдачи, календарная арифметика |
| Б3.1 и Г3 | **нет в ядре** | Вводит 02b: `channel_link_confirmations`, замена номера |
| Группы, членство, уведомления; веб-привязка, самозвонок | ядро §13 | Не входят в 02 (P07-04, P07-05, [P07-03-CONTRACT](P07-03-CONTRACT.md)) |

Область 02 — **решение о том, продолжает ли предъявленный платформенный endpoint прежнюю историю номера, и запись этого решения**. Всё, что делает решение видимым клиенту (проекция истории, P06, доставка), остаётся в 01, P06 и 05.

## 2. Срезы 02a и 02b

| Срез | Результат | Файлы | Зависимости | Критерий готовности |
|---|---|---|---|---|
| **02a** | Решение Б2/Б3/Б4 в одной транзакции: продолжение единственной подходящей идентичности, изоляция при пороге, неоднозначности, конфликте и известной перевыдаче; журнал решений; фиксация перевыдачи | `apps/api/src/requests/identity/` (новый модуль), `apps/api/src/requests/intake/` (точки вызова), `prisma/migrations/031_p07_identity_continuations/`, `apps/api/tests/p07-continuation-*.test.ts` | 01 (проекция происхождения заявки), ядро 025–030 | Б2 продолжает историю при открытой собственной заявке независимо от срока; Б3 изолирует на пороге и после; Б4 блокирует автопривязку; повтор возвращает записанное решение |
| **02b** | Б3.1 — одноразовое подтверждение из прежнего аккаунта в окне 6 календарных месяцев; Г3 — замена номера тем же endpoint | `apps/api/src/requests/identity/`, `prisma/migrations/032_p07_link_confirmations_number_change/`, `apps/api/tests/p07-link-confirmation-*.test.ts`, `apps/api/tests/p07-number-change-*.test.ts` | 02a | Повтор подтверждения не выдаёт права повторно; истечение окна и отзыв между вызовами сохраняют изоляцию; конкурентная замена номера завершается ровно один раз, обе стороны сохраняют историю |

**02a не включает:** выдачу клиентской проекции истории (01), изменение карточки и реестра P06, уведомления, группы. **02b не включает:** доказательное восстановление утраченной F-сессии, объединение номеров Г1/Г2 (P07-04), правила платформ (адаптеры).

## 3. Правила продолжения истории

### 3.1. Обозначения и кандидаты

| Символ | Значение | Источник |
|---|---|---|
| `E` | платформенный endpoint `(connection, subject)` после аутентификации события адаптером | ядро §1.2, §2.1 |
| `d` | `HMAC-SHA256` нормализованного E.164 в пространстве `p07-number-v1` + environment | ядро §1.2 |
| `T0` | `SELECT clock_timestamp()` после получения блокировок, необходимых для решения, пока транзакция удерживает их | [basis.ts:8](../apps/api/src/requests/intake/basis.ts#L8) |
| `A(I)` | `identity_activity.last_qualified_at` идентичности `I` | ядро §1.2, §10 |
| `N` | срок неактивности в календарных месяцах, по умолчанию 6 | [сценарии §1.3.6](P07-SCENARIOS.md#L38), [02-SPEC:17](P07-02-SPEC.md#L17) |
| `own(I)` | заявки, исходная принадлежность которых доказанно равна `I` | 01 (проекция происхождения) |
| `OPEN` | `status NOT IN ('CLOSED','CANCELLED')` из закрытого `ALL_STATUSES` | [registry.ts:190-196](../apps/api/src/requests/workflow/registry.ts#L190) |

Кандидаты `C(E,d)` — только **держатель открытого периода**, а не все, кто когда-либо владел номером:

```sql
SELECT n.identity_id
FROM foundation.phone_identity_numbers n
WHERE n.number_digest = $d
  AND n.digest_key_id = $digest_key
  -- Только открытый период: он и есть действующий держатель номера.
  -- Перевыдача закрывает прежний период с ended_reason='REISSUED', поэтому
  -- открытый период после перевыдачи принадлежит уже новому абоненту —
  -- отдельная сверка с number_reissue_events здесь не нужна (D57).
  AND n.valid_to IS NULL
  -- Привязка этого endpoint к этой идентичности уже отозвана — не продолжаем её.
  AND NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
                  WHERE b.endpoint_id = $E AND b.identity_id = n.identity_id AND b.state = 'REVOKED');
```

**Источник факта перевыдачи — `phone_identity_numbers.ended_reason='REISSUED'` (D57).** Прежняя редакция этого запроса обращалась к `number_reissue_events.digest_key_id`, колонке, которой в схеме таблицы нет. Теперь ни P07-01, ни P07-02 не читают `number_reissue_events` для решения: факт перевыдачи выражен закрытым периодом, а таблица событий остаётся аудитом (основание, доказательство, сотрудник).

Инвариант, который обязан держать P07-02 при Б4: закрыть старый период с `ended_reason='REISSUED'` **и** записать строку `number_reissue_events` в одной транзакции. Если записать только событие, P07-01 не увидит перевыдачу; если закрыть только период, потеряется основание.

**Закрытые периоды в кандидаты не входят (D45).** Прежняя редакция включала периоды с `ended_reason IN ('SUPERSEDED','ADMIN')`. Это создавало утечку: человек сменил номер (старый период закрыт как `SUPERSEDED`), потом старый номер достался другому. Второй человек подтверждал номер, попадал в кандидаты вместе с прежним владельцем и — при незакрытой заявке первого — получал его историю.

| Ситуация | Кандидат | Почему |
|---|---|---|
| Открытый период на `d` | да | действующий держатель номера |
| Период закрыт `SUPERSEDED` (смена номера) | **нет** | номер ушёл от прежнего владельца; продолжение выдало бы историю тому, кто сейчас держит номер |
| Период закрыт `ADMIN` (ручное решение) | **нет** | решение закрыло принадлежность; возврат требует нового подтверждения, а не наследования |
| Период закрыт `REISSUED` | **нет** | держатель сменился по определению |

**Цена решения.** Человек, сменивший номер и потом вернувшийся на старый, получит новую идентичность и не увидит прежнюю историю автоматически. Это осознанный выбор: восстановление в такой ситуации требует подтверждения принадлежности, а не вывода по номеру. Тишина здесь безопаснее, чем выдача чужой истории.

Следствие: раз закрытые периоды не участвуют, `|C(E,d)|` всегда `0` или `1`. Ветвь `AMBIGUOUS` (§3.5) остаётся как защита от будущих изменений схемы, но в первом срезе недостижима — это записано в тестах как ожидаемое поведение, а не как мёртвый код.

### 3.2. Б2 — продолжение при собственной незакрытой заявке

1. Проверить доказательство по таблице ядра §2.2: отказы `CHANNEL_PROOF_REQUIRED`, `CHANNEL_PROOF_STALE`, `CHANNEL_NOT_READY`, `INVALID_REQUEST`.
2. Взять `SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($digest))`, затем блокировку endpoint. Действует общий порядок номера и endpoint из [P07-01 §5.1.2](P07-01-CONTRACT.md#512-блокировка-номера-одно-пространство-на-все-подэтапы).
3. Найти или создать `E` по `(connection_id, subject)`; `first_seen_at` не меняется, `last_seen_at` обновляется.
4. Если у `E` есть действующая привязка для предъявленного номера, применяется Б1: вернуть `CONTINUED_EXISTING` без записи нового решения и без выдачи новых прав. Для привязки к другому номеру сверить правила конфликта и Г3.
5. Проверить известную перевыдачу по §3.4, затем вычислить `C(E,d)` для обычного продолжения. Если номер ранее не использовался, применяется создание новой истории. При неоднозначности действует §3.5.
6. При `own(I) ∩ OPEN ≠ ∅` — **продолжить `I`** независимо от `A(I)` и `N` ([сценарии Б2](P07-SCENARIOS.md#L204), [IDENTITY §Б2](P07-IDENTITY.md#L27)). Иначе перейти к Б3 (§3.3).

`own(I)` считается только по доказанной принадлежности: заявка другого номера группы, заявка без подтверждённой проекции происхождения и заявление номера в контактной ревизии основанием Б2 не являются ([IDENTITY §Б2](P07-IDENTITY.md#L27), [02-SPEC:16](P07-02-SPEC.md#L16)).

Продолжение записывается как новая строка `endpoint_bindings` (`binding_version=1`, `state='ACTIVE'`), строка `identity_continuations` (`rule='B2'`, `outcome='CONTINUED'`) и `UPDATE identity_activity SET last_qualified_at = GREATEST(last_qualified_at, $T0)`. Новый период владения не открывается: у `I` он уже есть.

### 3.3. Б3 — порог неактивности

Если `own(I) ∩ OPEN = ∅` (все свои заявки закрыты, включая случай «заявок нет»):

```sql
-- Порог считается ДО учёта нового входа: A(I) читается до любых записей активности.
SELECT a.last_qualified_at,
       foundation.p07_add_calendar_months(a.last_qualified_at, $N) AS threshold_at
FROM foundation.identity_activity a WHERE a.identity_id = $I;
```

`threshold_at IS NULL` (нет строки активности) даёт изоляцию с `reason='UNKNOWN_ACTIVITY'`; `T0 < threshold_at` — продолжение `I` (`rule='B3'`, `reason='WITHIN_THRESHOLD'`); `T0 >= threshold_at` — изоляцию с `reason='STALE_ACTIVITY'`.

Б2 использует актуальный статус собственной заявки после получения блокировки её строки. Если закрытие зафиксировано раньше, проверка следующей открытой заявки либо Б3 выполняется в той же транзакции. Если первой зафиксирована привязка Б2 по открытой заявке, последующее штатное закрытие заявки сохраняет привязку. Для Б3 версия настройки `N` фиксируется при решении, повтор команды возвращает то же решение.

Равенство порогу относится к длительному отсутствию ([02-SPEC:17](P07-02-SPEC.md#L17), [IDENTITY §Б3.1](P07-IDENTITY.md#L46)). Сравнение выполняется **до** записи активности нового входа: первый запуск новым аккаунтом не продлевает срок прежней идентичности (ядро §10 п.6). При изоляции активность обновляется только у созданной идентичности.

### 3.4. Б4 — известная перевыдача

Перевыдача фиксируется строкой `number_reissue_events` (§6) и означает: старый период закрыт `ended_reason='REISSUED'`, для нового абонента создана **новая** идентичность и **новый** открытый период, старая строка не изменяется (инвариант ядра §1.2). После фиксации:

1. `C(E,d)` для прежнего endpoint больше не содержит старую идентичность.
2. Любая попытка продолжить старую идентичность по одному совпадению `d` даёт изоляцию `reason='REISSUED'` — даже при `own(I) ∩ OPEN ≠ ∅` ([сценарии Б4](P07-SCENARIOS.md#L259)).
3. Привязка прежнего endpoint отзывается (`revoke_reason='REISSUED'`), и повтор прежнего доказательства возвращает `BINDING_REVOKED` (ядро §7.3). Остаточный риск незамеченной перевыдачи для Б2 принят владельцем ([02-SPEC:27](P07-02-SPEC.md#L27)); 02 его не устраняет и не имитирует устранение.
4. Подтверждённый новый владелец с действующей привязкой к новой идентичности обслуживается по этой привязке. Закрытый период блокирует продолжение прежней истории и не блокирует обслуживание новой. Первичную привязку нового endpoint в ветви Б4 разрешает только подтверждённая операция перевыдачи с согласованным полномочием.

**Фиксация менеджером.** После обращения нового владельца менеджер проверяет случай вручную и фиксирует решение в городе обслуживаемого обращения. Операция проверяет право менеджера в этом городе, доверенное подтверждение номера со стороны нового аккаунта и ссылку на результат ручной проверки. Запись получает `basis='STAFF_EVIDENCE'`, `staff_id` и `evidence_ref`. Одного заявления клиента или подтверждения контроля над номером недостаточно для фиксации перевыдачи. Городской доступ к этой операции не даёт прав читать старую историю. Для проверки с недостаточным основанием привязка и старые права остаются без изменений.

С P07-02 первичный вход через оформление заявки вызывает то же решение Б2/Б3/Б4. Регрессия для Б3 использует новый аккаунт с известным номером и старую закрытую заявку и проверяет, что отправка заявки не открывает старую историю.

### 3.5. Формальные условия «неоднозначности» и «конфликта»

| Условие | Предикат | Результат | Код |
|---|---|---|---|
| Неоднозначность | `\|C(E,d)\| ≠ 1` (несколько кандидатов либо ноль при `d`, встречавшемся в `phone_identity_numbers`) | изоляция `AMBIGUOUS`, создаётся новая идентичность | `IDENTITY_CONFLICT` (409) при запросе доступа к истории, иначе `HISTORY_NOT_AVAILABLE` |
| Конфликт привязки | `E` имеет `ACTIVE`-привязку к `I₁`, а предъявленный номер даёт `I₂ ≠ I₁` | изоляция, `reason='CONFLICT'` | `IDENTITY_CONFLICT` |
| Конфликт подтверждений | открытый период на `d` у `I₀`, а заявленное основание (F-сессия, кандидат 03a, менеджерская заявка) называет `I₁ ≠ I₀`; либо два свежих доказательства `E` в одном окне называют разные номера | изоляция, `reason='CONFLICT'` | `IDENTITY_CONFLICT`; для второго доказательства — `CHANNEL_PROOF_STALE` (409) |
| Отозванная привязка | `∃ b: b.endpoint_id=E AND b.state='REVOKED'` | автопродолжение запрещено | `BINDING_REVOKED` (404) |
| Гонка первого обращения | параллельное открытие периода на `d` | проигравший получает отказ | `IDENTITY_CONFLICT` (409) |
| Не группа | `own(I) ∩ OPEN = ∅`, но `∃ OPEN` у другого участника группы | это **не** конфликт: основание Б2 отсутствует, решение уходит в Б3 | — |

Правило ядра §11 сохраняется: отказ в доступе к чужой истории — всегда `404`, никогда `403` ([ядро §11](P07-CORE-CONTRACT.md#12-таблицы)).

### 3.6. Блокировки, транзакция, изолированная идентичность

Порядок блокировок: `advisory(подключение, shared) → advisory(номер) → advisory(endpoint) → channel_endpoints → phone_identity_numbers → endpoint_bindings → identity_activity → identity_continuations → audit/outbox`. Все записи решения, привязки, активности и аудита выполняются в одной транзакции с `SET LOCAL synchronous_commit=on`, как принято в приёме ([service.ts:160-184](../apps/api/src/requests/intake/service.ts#L160)). Незавершённый исход даёт откат и `NOT_READY` (503).

Изоляция Б3 создаёт `foundation.phone_identities` без строки `phone_identity_numbers`: открытый период номера уже принадлежит другой идентичности, а частичный уникальный индекс запрещает второй. Создаются привязка `endpoint_bindings(E → I_new)` и активность `identity_activity` для `I_new`. Новые заявки относятся к `I_new`. При неоднозначности или конфликте нейтральный отказ §3.5 закрывает текущую отправку, а подтверждённая перевыдача проходит отдельную ветвь Б4.

Для оформления в изолированной истории Б3 миграция 031 дополняет guard создания заявки. После вставки активной привязки сервер фиксирует в решении `B3 / ISOLATED` её `isolated_binding_id`. Guard требует совпадения решения с `origin.binding_id`, `origin.endpoint_id`, `origin.identity_id = decision.created_identity_id` и `proof.number_digest = decision.number_digest`. Доказательство относится к текущему подключению и погашено этой заявкой. Может использоваться новое доказательство того же номера. При открытом периоде применяется сверка с периодом. При отзыве привязки или открытии периода с другим номером решение об изоляции больше не даёт основания для создания.

Фиксация Б4 под блокировкой номера отзывает прежние привязки к закрываемому периоду и основанные на старых решениях Б3 привязки этого номера. Действующий доступ подтверждённого нового владельца строится на открытом новом периоде. Это сохраняет изоляцию прежних заявок.

## 4. Б3.1 — подтверждение из прежнего аккаунта

### 4.1. Последовательность

1. Новый endpoint: «Да, этот номер всё ещё мой» в новом боте создаёт запрос на конкретную связь — строка `channel_link_confirmations` в состоянии `ISSUED`.
2. Прежний endpoint: открывает прежний бот, подтверждает прежний платформенный ID и предъявляет свежее штатное доказательство того же номера; записей не создаётся.
3. Сервер: в одной транзакции проверяет окно, оба endpoint, версию привязки, `d`, отсутствие отзыва и перевыдачи, затем гасит запрос (`state='CONSUMED'`, `consumed_at`), фиксирует связь и аудит.

Кнопка, вход в сеть, обычное сообщение, совпадение имени или username доказательством не являются ([сценарии Б3.1](P07-SCENARIOS.md#L252)).

### 4.2. Таблица `channel_link_confirmations`

Колонки: `id`, `new_endpoint_id`, `old_endpoint_id`, `old_binding_id`, `binding_version`, `number_digest`, `issued_at`, `expires_at`, `state`, `consumed_at`. `binding_version` — версия привязки на момент выпуска; `number_digest` — подтверждаемый номер (32 байта); `state` ∈ `ISSUED`, `CONSUMED`, `EXPIRED`, `REVOKED`; `consumed_at` заполняется только при `CONSUMED`.

Ограничения: `new_endpoint_id <> old_endpoint_id`; FK на `channel_endpoints`; составной FK `(old_binding_id, old_endpoint_id)` → `endpoint_bindings(id, endpoint_id)`; `octet_length(number_digest)=32`; `expires_at > issued_at`; `(state='CONSUMED') = (consumed_at IS NOT NULL)`; закрытый `state`.

Частичные уникальные индексы: `channel_link_confirmations_open_new_key (new_endpoint_id) WHERE state='ISSUED'` — у нового аккаунта один открытый запрос; `channel_link_confirmations_consumed_pair_key (new_endpoint_id, old_endpoint_id) WHERE state='CONSUMED'` — повтор не выдаёт права повторно.

### 4.3. Окно 6 календарных месяцев

Окно отсчитывается от **серверной даты первой регистрации нового endpoint** (`channel_endpoints.first_seen_at`, ядро §1.2), а не от активности и не от `issued_at`:

```sql
-- Выпуск разрешён только пока окно не закрыто: clock_timestamp() < window_end,
-- expires_at := LEAST(issued_at + 6 календарных месяцев, window_end).
SELECT foundation.p07_add_calendar_months(e.first_seen_at, 6) AS window_end
FROM foundation.channel_endpoints e WHERE e.id = $new_endpoint_id;
```

Расчёт в UTC, день ограничен последним днём целевого месяца; равенство границе закрывает окно; повторная попытка и любая активность срок не перезапускают ([IDENTITY §Б3.1](P07-IDENTITY.md#L40)). Срок Б3.1 считается **отдельно** от `N` в Б3 и не зависит от `A(I)`: прежний аккаунт с подтверждённым прежним номером пользуется своим действующим доступом независимо от давности активности ([02-SPEC:23](P07-02-SPEC.md#L23)).

### 4.4. Одна транзакция и повтор

Проверка и расходование запроса выполняются одной транзакцией под `SELECT ... FOR UPDATE` на строке `channel_link_confirmations`, затем на `old_binding_id`. Обязательные проверки: `state='ISSUED'`; `T0 < expires_at`; `old_binding.state='ACTIVE'` и `old_binding.binding_version = binding_version`; оба свежих доказательства дают один `number_digest`; нет `number_reissue_events` по `d` после `issued_at`; нет отзыва между вызовами.

| Ситуация | Результат |
|---|---|
| Успех | `state='CONSUMED'`; прежняя привязка `new_endpoint → I_new` переведена в `REVOKED` с `revoke_reason='CONTINUATION'`; создана новая привязка `new_endpoint → I_old` с `binding_version = прежний + 1`; записано продолжение `identity_continuations(prior_identity_id = I_new)`; доступ к объединённой истории по действующим правилам |
| Повтор того же запроса | исходный результат, `replayed:true` (200), новых прав нет |
| `state='CONSUMED'` с другим содержимым | `IDEMPOTENCY_KEY_REUSED` (409) |
| Истёкшее окно | `HISTORY_NOT_AVAILABLE` (404), `state='EXPIRED'` |
| Отзыв привязки между вызовами | `BINDING_REVOKED` (404) |
| Подмена целевого аккаунта | `IDENTITY_CONFLICT` (409), запрос не расходуется |

Б3.1 открывает **собственную** историю и сама по себе не объединяет группы, не переносит согласия на сообщения и не меняет основной канал заявок ([IDENTITY §Б3.1](P07-IDENTITY.md#L44)).

### 4.5. Что происходит с заявками, созданными в новом аккаунте до подтверждения

До успешного Б3.1 новый аккаунт жил в изолированной истории: его заявки имели собственную `phone_identities`, отдельную от прежней. После подтверждения связи эти две идентичности не сливаются — исходная принадлежность заявки неизменна (ядро §1.2).

**Решение владельца (D25): заявка остаётся у нового аккаунта и одновременно появляется в старой истории.**

Механика опирается на реальные колонки `identity_continuations` из §6: `identity_id` — идентичность, к которой относится решение, `created_identity_id` — созданная изолированная, `prior_identity_id` — прежняя идентичность, в которую выполняется продолжение.

| Шаг | Действие |
|---|---|
| 1 | **Закрыть старую привязку, затем создать новую.** Один endpoint не может иметь две активные привязки: частичный уникальный индекс `endpoint_bindings_active_endpoint_key` ([ядро §1.2](P07-CORE-CONTRACT.md#12-таблицы)) это запрещает. Поэтому прежняя привязка `E → I_new` переводится в `state='REVOKED'`, `revoke_reason='CONTINUATION'`, а затем вставляется новая `E → I_old` с `binding_version = прежний + 1`. Обе операции — в одной транзакции |
| 2 | Строки `request_channel_origins.identity_id` **не переписываются**: заявки, созданные в новом аккаунте, остаются за `I_new` |
| 3 | Записывается продолжение: `identity_continuations(identity_id = I_old, prior_identity_id = I_new, rule = 'B31', outcome = 'CONTINUED')` |
| 4 | Чтение истории объединяет заявки по `identity_id = I_old OR identity_id IN (SELECT prior_identity_id … WHERE identity_id = I_old)` |
| 5 | Повтор вычисления не создаёт вторую строку: уникальность пары `(identity_id, prior_identity_id)` под частичным индексом |

```sql
-- Проверка на чтении: вся цепочка продолжений, а не только один шаг назад.
-- Рекурсивный обход вверх по prior_identity_id с защитой от циклов.
WITH RECURSIVE chain(id) AS (
    SELECT $I_old
  UNION
    SELECT c.prior_identity_id
      FROM foundation.identity_continuations c
      JOIN chain ON c.identity_id = chain.id
     WHERE c.prior_identity_id IS NOT NULL
)
SELECT request.public_number::text, request.status, request.created_at
  FROM foundation.request_channel_origins origin
  JOIN foundation.requests request ON request.id = origin.request_id
 WHERE origin.identity_id IN (SELECT id FROM chain)
   AND (origin.endpoint_id = $endpoint_id OR $mode = 'ALLOWED')
 ORDER BY request.created_at DESC, request.public_number DESC
 LIMIT $limit;
```

**Почему рекурсивно.** Прежняя редакция брала только непосредственные продолжения одним подзапросом. Клиент, менявший аккаунт дважды, терял из вида заявки первого периода: цепочка `I_1 → I_2 → I_3` при чтении из `I_3` давала только `I_2`, а `I_1` выпадал. Рекурсивный обход собирает всю цепочку.

Ограничения:

1. `UNION` (а не `UNION ALL`) останавливает обход при повторном появлении идентичности, поэтому цикл не приводит к зацикливанию запроса.
2. Глубина ограничена на уровне приложения (не более 32 переходов); превышение — `NOT_READY` и запись в аудит. Практический предел: одна цепочка — это один человек, меняющий аккаунт.
3. Обход идёт только вверх по `prior_identity_id`: идентичности, которые стали продолжением **этой**, в её историю не входят — иначе клиент увидел бы заявки того, кто позже привязался к его номеру.
4. Порядок и курсор остаются прежними; `scope` курсора включает идентичность и режим, поэтому изменение цепочки ломает курсор и чтение начинается заново.

Почему не переносить `identity_id`: перенос означал бы переписывание происхождения заявки, а происхождение неизменно по инварианту ядра. Кроме того, при отзыве связи перенос пришлось бы откатывать, а это уже переписывание истории.

Почему не оставлять заявку только у нового: клиент потерял бы из вида заявку, которую только что создал, — она исчезла бы из его истории после подтверждения связи.

Почему нужна отдельная колонка `prior_identity_id`: существующая пара `identity_id`/`created_identity_id` описывает решение «создана новая изолированная идентичность», но не выражает обратный переход «изолированная идентичность стала продолжением прежней». Без отдельной колонки эту связь пришлось бы выводить из истории решений, а вывод по истории не может быть ограничением БД.

Ограничение: цепочка продолжений не создаёт циклов. При вставке проверяется, что `prior_identity_id` не является потомком `identity_id`; нарушение — `IDENTITY_CONFLICT`.

## 5. Г3 — смена номера тем же endpoint

**5.1. Предусловия.** Тот же `endpoint_id` (`subject` не изменился); свежее доказательство нового номера; прежний период владения открыт; действующая привязка `E → I` существует. Смена одновременно номера и `subject` — не Г3, а Б2/Б3/Б4 с новым endpoint ([сценарии Г3](P07-SCENARIOS.md#L345)).

**5.2. Порядок.** (1) Взять блокировки номера **одной функцией и в одном пространстве**, что и P07-01: `SELECT pg_advisory_xact_lock(foundation.p07_number_lock_key($d_old))`, затем то же для `$d_new`, причём в детерминированном порядке (меньший hex первым) — это исключает взаимную блокировку встречных замен. Прежняя редакция использовала `pg_advisory_xact_lock(705025, …)`, то есть другое пространство и двухаргументную форму с `bigint`: конкурентное оформление и смена номера не сериализовались, а сам вызов падал с `42883`. (2) Закрыть прежний период: `UPDATE phone_identity_numbers SET valid_to=$T0, ended_reason='SUPERSEDED' WHERE id=$old_number_id AND valid_to IS NULL`; ровно одна строка, иначе `CONFLICT`. (3) Проверить занятость нового номера: открытый период `d_new` у другой идентичности, членство другой идентичности в группе, известная перевыдача по `d_new` ([IDENTITY §Г3](P07-IDENTITY.md#L34)). (4) Открыть новый период для **той же** `I` с `valid_from=$T0`. (5) Отозвать прежнюю привязку (`state='REVOKED'`, `revoke_reason='NUMBER_CHANGED'`) и вставить новую с `binding_version = old.binding_version + 1`: устаревшие действия и токены инвалидируются, привязки остаются append-only. (6) Записать `identity_number_changes` и `identity_continuations` (`rule='G3'`), инициировать пересчёт маршрута и аудит.

**Ожидаемая развязка конкуренции (критерий приёмки).** Оформление заявки на номере `d` и смена номера, затрагивающая `d`, сериализуются на одном ключе `p07_number_lock_key($d)`. Возможны ровно два исхода, и оба допустимы:

| Кто получил блокировку первым | Что происходит | Что видит проигравший |
|---|---|---|
| Смена номера | период `d` закрыт; оформление видит закрытый период | оформление создаёт новую идентичность (случай 1) либо `IDENTITY_CONFLICT` (случай 3) — по правилам P07-01 |
| Оформление | заявка создана на `d` | смена номера продолжает: заявка остаётся у прежней идентичности, история не переписывается |

Ни в одном из исходов не появляется лишней привязки: каждая транзакция создаёт не более одной активной привязки на endpoint, что уже держит `endpoint_bindings_active_endpoint_key`.

**5.3. Занятый номер и конкурентная замена.** Если `d_new` занят, замена **не выполняется целиком**: обе стороны сохраняют историю, привязки и членство, выдача прав, изменение маршрута и перенос заявок блокируются, клиент получает нейтральный ответ без сведений о другой стороне ([IDENTITY §Г3](P07-IDENTITY.md#L34)). Код — `IDENTITY_CONFLICT` (409) без деталей. Откат транзакции обязан вернуть прежний период в состояние `valid_to IS NULL`; §10 проверяет это отдельно. Две одновременные попытки занять один свободный номер: завершается ровно одна. Пока доказательства связанных endpoint расходятся, операции, которым нужен текущий номер, на старом доказательстве закрыты ([IDENTITY §Г3](P07-IDENTITY.md#L30)): после замены `binding_version` вырос, и носитель прежней версии получает `PRECONDITION_FAILED` (412) либо `BINDING_REVOKED` (404).

## 6. DDL

Полный SQL срезов 02: 031 (02a) и 032 (02b), продолжают 025–030 ядра ([ядро §12](P07-CORE-CONTRACT.md#12-таблицы)).

```sql
-- 031 · календарная арифметика: единственная реализация порогов Б3 и Б3.1.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE FUNCTION foundation.p07_add_calendar_months(at timestamptz, months integer)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SET search_path=pg_catalog AS $$
    WITH local AS (SELECT at AT TIME ZONE 'UTC' AS t),
         target AS (SELECT date_trunc('month', t) + make_interval(months => months) AS tm, t FROM local),
         edge AS (SELECT tm, t, tm + interval '1 month' - interval '1 day' AS last_day FROM target)
    SELECT (tm + make_interval(days => LEAST(extract(day from t)::integer,
              extract(day from last_day)::integer) - 1) + (t - date_trunc('day', t))) AT TIME ZONE 'UTC'
    FROM edge;
$$;

-- 1. Журнал решений. Одна строка = одно решение по одному предъявлению.
CREATE TABLE foundation.identity_continuations (
    id uuid PRIMARY KEY,
    endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    identity_id uuid REFERENCES foundation.phone_identities(id),
    created_identity_id uuid REFERENCES foundation.phone_identities(id),
    -- D25: прежняя идентичность, продолжением которой стала эта. Заполняется только Б3.1.
    prior_identity_id uuid REFERENCES foundation.phone_identities(id),
    rule varchar(8) NOT NULL CHECK (rule IN ('B2','B3','B4','B31','G3')),
    outcome varchar(16) NOT NULL CHECK (outcome IN ('CONTINUED','ISOLATED')),
    reason varchar(32) NOT NULL CHECK (reason IN ('OPEN_REQUEST','WITHIN_THRESHOLD','STALE_ACTIVITY',
        'UNKNOWN_ACTIVITY','AMBIGUOUS','CONFLICT','REISSUED','BINDING_REVOKED','NUMBER_CHANGED')),
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    proof_id uuid NOT NULL REFERENCES foundation.channel_proofs(id),
    isolated_binding_id uuid UNIQUE REFERENCES foundation.endpoint_bindings(id),
    activity_at timestamptz,
    threshold_at timestamptz,
    threshold_months integer CHECK (threshold_months BETWEEN 1 AND 120),
    decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (identity_id IS NOT NULL),
    CHECK ((outcome='CONTINUED') = (created_identity_id IS NULL)
       AND identity_id IS DISTINCT FROM created_identity_id),
    CHECK ((rule='B3' AND outcome='ISOLATED') = (isolated_binding_id IS NOT NULL)),
    CHECK ((threshold_at IS NULL) = (threshold_months IS NULL)),
    -- D46: неизвестная активность — законный результат Б3, а не ошибка.
    -- Порог в этом случае не вычисляется (нет строки активности), поэтому
    -- threshold_at и threshold_months остаются пустыми — CHECK это разрешает.
    CHECK (rule <> 'B3'
        OR (reason = 'UNKNOWN_ACTIVITY'
            AND activity_at IS NULL AND threshold_at IS NULL AND threshold_months IS NULL)
        OR (reason IN ('WITHIN_THRESHOLD','STALE_ACTIVITY')
            AND activity_at IS NOT NULL AND threshold_at IS NOT NULL)),
    -- D25: продолжение прежней идентичности выражается только правилом Б3.1.
    CHECK (prior_identity_id IS NULL
        OR (rule='B31' AND outcome='CONTINUED' AND prior_identity_id IS DISTINCT FROM identity_id))
);
-- D47: повторная смена номера на том же endpoint разрешена, поэтому индекс
-- ограничивает не «одно продолжение за всю жизнь», а одну активную привязку —
-- её уже держит endpoint_bindings_active_endpoint_key.
-- Прежний уникальный индекс здесь НЕ создаётся и потому не удаляется:
-- DROP INDEX на несуществующий индекс остановил бы чистую установку.
CREATE INDEX identity_continuations_endpoint_idx
    ON foundation.identity_continuations(endpoint_id, decided_at DESC);
-- D25: одна связь «это продолжение той» на пару идентичностей.
CREATE UNIQUE INDEX identity_continuations_prior_key
    ON foundation.identity_continuations(identity_id, prior_identity_id)
    WHERE prior_identity_id IS NOT NULL;
-- Повтор изоляции того же предъявления возвращает записанное решение.
CREATE UNIQUE INDEX identity_continuations_isolated_claim_key
    ON foundation.identity_continuations(endpoint_id, number_digest) WHERE outcome='ISOLATED';

-- 2. Известная перевыдача (Б4): основание смены владельца.
CREATE TABLE foundation.number_reissue_events (
    id uuid PRIMARY KEY,
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    -- D57: решение о перевыдаче принимается по закрытому периоду, а не по этой строке.
    -- Колонка нужна для поиска события по номеру в аудите.
    digest_key_id varchar(64) NOT NULL,
    old_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    old_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    new_identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    new_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    basis varchar(24) NOT NULL CHECK (basis IN
        ('PROVIDER_NOTICE','STAFF_EVIDENCE','SUBSCRIBER_CLAIM','ADMIN')),
    evidence_ref uuid NOT NULL,
    staff_id uuid,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (old_identity_id <> new_identity_id),
    CHECK ((basis IN ('STAFF_EVIDENCE','ADMIN')) = (staff_id IS NOT NULL))
);

-- 3. Явно названные UPDATE ядра: только перечисленные колонки.
ALTER TABLE foundation.endpoint_bindings
    ADD CONSTRAINT endpoint_bindings_id_endpoint_key UNIQUE (id, endpoint_id);
GRANT UPDATE(valid_to, ended_reason) ON foundation.phone_identity_numbers TO fixlevelup_runtime;
GRANT UPDATE(last_qualified_at) ON foundation.identity_activity TO fixlevelup_runtime;
GRANT UPDATE(last_seen_at) ON foundation.channel_endpoints TO fixlevelup_runtime;
GRANT UPDATE(state, revoked_at, revoke_reason) ON foundation.endpoint_bindings TO fixlevelup_runtime;
REVOKE ALL ON foundation.identity_continuations, foundation.number_reissue_events
    FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.identity_continuations, foundation.number_reissue_events
    TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.p07_add_calendar_months(timestamptz, integer)
    FROM PUBLIC, fixlevelup_runtime;
GRANT EXECUTE ON FUNCTION foundation.p07_add_calendar_months(timestamptz, integer) TO fixlevelup_runtime;

-- История решений и перевыдач неизменяема: UPDATE, DELETE и TRUNCATE запрещены.
DO $$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ARRAY['identity_continuations','number_reissue_events'] LOOP
        EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE OR TRUNCATE ON foundation.%I
            FOR EACH STATEMENT EXECUTE FUNCTION foundation.catalog_reject_history_change()', rel||'_immutable', rel);
    END LOOP;
END $$;
COMMIT;
```

```sql
-- 032 · Б3.1: одноразовое подтверждение из прежнего аккаунта.
BEGIN;
SET LOCAL search_path = pg_catalog;
CREATE TABLE foundation.channel_link_confirmations (
    id uuid PRIMARY KEY,
    new_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    old_endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    old_binding_id uuid NOT NULL,
    binding_version integer NOT NULL CHECK (binding_version > 0),
    number_digest bytea NOT NULL CHECK (octet_length(number_digest)=32),
    issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    state varchar(16) NOT NULL DEFAULT 'ISSUED'
        CHECK (state IN ('ISSUED','CONSUMED','EXPIRED','REVOKED')),
    consumed_at timestamptz,
    CHECK (new_endpoint_id <> old_endpoint_id),
    CHECK (expires_at > issued_at),
    CHECK ((state='CONSUMED') = (consumed_at IS NOT NULL)),
    CONSTRAINT channel_link_confirmations_binding_fkey FOREIGN KEY (old_binding_id, old_endpoint_id)
        REFERENCES foundation.endpoint_bindings(id, endpoint_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX channel_link_confirmations_open_new_key
    ON foundation.channel_link_confirmations(new_endpoint_id) WHERE state='ISSUED';
CREATE UNIQUE INDEX channel_link_confirmations_consumed_pair_key
    ON foundation.channel_link_confirmations(new_endpoint_id, old_endpoint_id) WHERE state='CONSUMED';

-- Окно Б3.1: не более шести календарных месяцев от первой регистрации нового
-- endpoint. Проверка требует другой таблицы, поэтому триггер, а не CHECK.
CREATE FUNCTION foundation.channel_link_confirmations_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE window_end timestamptz;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.id,NEW.new_endpoint_id,NEW.old_endpoint_id,NEW.old_binding_id,NEW.binding_version,
               NEW.number_digest,NEW.issued_at,NEW.expires_at) IS DISTINCT FROM
           ROW(OLD.id,OLD.new_endpoint_id,OLD.old_endpoint_id,OLD.old_binding_id,OLD.binding_version,
               OLD.number_digest,OLD.issued_at,OLD.expires_at) THEN
            RAISE EXCEPTION 'Link confirmation identity is immutable' USING ERRCODE='23514';
        END IF;
        IF OLD.state <> 'ISSUED' THEN
            RAISE EXCEPTION 'Link confirmation is already closed' USING ERRCODE='23514';
        END IF;
        RETURN NEW;
    END IF;
    SELECT foundation.p07_add_calendar_months(e.first_seen_at, 6) INTO window_end
        FROM foundation.channel_endpoints e WHERE e.id = NEW.new_endpoint_id;
    IF window_end IS NULL OR NEW.expires_at > window_end OR clock_timestamp() >= window_end THEN
        RAISE EXCEPTION 'Link confirmation is outside the B3.1 window' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_link_confirmations_guard BEFORE INSERT OR UPDATE
    ON foundation.channel_link_confirmations FOR EACH ROW
    EXECUTE FUNCTION foundation.channel_link_confirmations_guard();

CREATE TABLE foundation.identity_number_changes (
    id uuid PRIMARY KEY,
    identity_id uuid NOT NULL REFERENCES foundation.phone_identities(id),
    endpoint_id uuid NOT NULL REFERENCES foundation.channel_endpoints(id),
    old_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    new_number_id uuid NOT NULL UNIQUE REFERENCES foundation.phone_identity_numbers(id),
    old_binding_id uuid NOT NULL REFERENCES foundation.endpoint_bindings(id),
    new_binding_id uuid NOT NULL REFERENCES foundation.endpoint_bindings(id),
    proof_id uuid NOT NULL REFERENCES foundation.channel_proofs(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (old_number_id <> new_number_id),
    CHECK (old_binding_id <> new_binding_id)
);
REVOKE ALL ON foundation.channel_link_confirmations, foundation.identity_number_changes
    FROM PUBLIC, fixlevelup_runtime;
GRANT SELECT, INSERT, UPDATE(state, consumed_at) ON foundation.channel_link_confirmations
    TO fixlevelup_runtime;
GRANT SELECT, INSERT ON foundation.identity_number_changes TO fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.channel_link_confirmations_guard()
    FROM PUBLIC, fixlevelup_runtime;
CREATE TRIGGER identity_number_changes_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
    ON foundation.identity_number_changes FOR EACH STATEMENT
    EXECUTE FUNCTION foundation.catalog_reject_history_change();
COMMIT;
```

## 7. TS-типы

```ts
import type { Actor } from '../requests/intake/effects.js';

export type ContinuationRule = 'B2' | 'B3' | 'B4' | 'B31' | 'G3';
export type ContinuationOutcome = 'CONTINUED' | 'ISOLATED';
export type ContinuationReason = 'OPEN_REQUEST' | 'WITHIN_THRESHOLD' | 'STALE_ACTIVITY'
  | 'UNKNOWN_ACTIVITY' | 'AMBIGUOUS' | 'CONFLICT' | 'REISSUED' | 'BINDING_REVOKED' | 'NUMBER_CHANGED';

/** Проверенный адаптером вход; форма совпадает с доказательством ядра §2.2. */
export interface ChannelClaim { readonly provider: 'TG' | 'VK' | 'MAX'; readonly connectionId: string;
  readonly subject: string; readonly number: string; readonly payloadSha256: string; readonly issuedAt: string }
export interface ContinueHistoryInput { readonly claim: ChannelClaim; readonly key: string;
  readonly activityMonths?: number }
export interface ContinueHistoryResult {
  readonly outcome: ContinuationOutcome; readonly rule: ContinuationRule; readonly reason: ContinuationReason;
  readonly identityId: string;         // продолженная либо созданная
  readonly bindingId: string | null;   // null только при ISOLATED без привязки
  readonly bindingVersion: number | null; readonly clientHistory: 'OWN' | 'NONE'; readonly replayed: boolean;
}
export interface LinkConfirmationIssueInput { readonly newEndpointId: string; readonly oldEndpointId: string;
  readonly number: string; readonly key: string }
export interface LinkConfirmationIssueResult { readonly confirmationId: string; readonly expiresAt: string;
  readonly windowEnd: string }
export interface LinkConfirmationCompleteInput { readonly confirmationId: string; readonly key: string;
  readonly oldClaim: ChannelClaim;   // свежее доказательство прежнего аккаунта
  readonly newClaim: ChannelClaim }  // свежее доказательство нового аккаунта
export interface ReplaceNumberInput { readonly endpointId: string; readonly oldClaim: ChannelClaim;
  readonly newClaim: ChannelClaim; readonly key: string }
export interface ReplaceNumberResult { readonly identityId: string; readonly oldNumberId: string;
  readonly newNumberId: string; readonly bindingId: string; readonly bindingVersion: number;
  readonly changedAt: string }
/** Единственный порт 02: HTTP и адаптеры вызывают только его. */
export interface IdentityContinuationApi {
  continueHistory(actor: Actor, input: ContinueHistoryInput): Promise<ContinueHistoryResult>;
  issueLinkConfirmation(actor: Actor, input: LinkConfirmationIssueInput): Promise<LinkConfirmationIssueResult>;
  completeLinkConfirmation(actor: Actor, input: LinkConfirmationCompleteInput): Promise<ContinueHistoryResult>;
  replaceNumber(actor: Actor, input: ReplaceNumberInput): Promise<ReplaceNumberResult>;
}
```

## 8. Коды отказа

Новых кодов 02 не вводит: используются коды ядра §11 и действующий словарь [errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3).

| Код | HTTP | Когда в 02 |
|---|---|---|
| `CHANNEL_PROOF_REQUIRED` | 403 | нет доказательства, недопустимый `method`, endpoint чужой подключению |
| `CHANNEL_PROOF_STALE` | 409 | доказательство просрочено или противоречит второму доказательству окна |
| `CHANNEL_NOT_READY` | 409 | подключение не `ACTIVE` |
| `IDENTITY_CONFLICT` | 409 | несколько кандидатов, привязка к другой идентичности, занятый номер в Г3, гонка первого обращения |
| `BINDING_REVOKED` | 404 | привязка отозвана; исход не раскрывается |
| `HISTORY_NOT_AVAILABLE` | 404 | порог Б3, истёкшее окно Б3.1, неизвестная активность, известная перевыдача |
| `PRECONDITION_FAILED` | 412 | носитель устаревшей `binding_version` после Г3 |
| `IDEMPOTENCY_KEY_REUSED` | 409 | тот же ключ с другим содержимым |
| `NOT_READY` | 503 | незавершённый исход транзакции |

Отсутствие доступа к чужой истории всегда `404`, никогда `403` (ядро §11).

## 9. Совместимость

| Что | Гарантия 02 |
|---|---|
| `request_session_submits` и его guard ([migration.sql:124-149](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L124), [:399-411](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L399)) | Не изменяются: 02 не пишет и не читает F-подачу |
| `request_effect_guard` ([migration.sql:359-562](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L359)) | Не заменяется: 02 не добавляет команд заявки и не меняет `principal` |
| Акторы `F`/`STAFF`/`SYSTEM` в `request_events`; `formBasis`/`manualBasis` ([service.ts:201-218](../apps/api/src/requests/intake/service.ts#L201)) | Не расширяются и не пересчитываются: 02 не пишет событий заявки и не меняет оснований |
| Видимость реестра и телефонный поиск P06 ([registry/store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39), [:89-96](../apps/api/src/requests/registry/store.ts#L89)) | Без изменений: третья ветвь видимости вводится в 01/03a |
| Миграции P05/P06 (001–024) и проекция происхождения (01) | 001–024 не переписываются; 031/032 только добавляют объекты и четыре гранта `UPDATE`. Проекция 01 — обязательный вход: без неё `own(I)` не вычислим и Б2 не применяется |

Четыре гранта `UPDATE` — единственное расширение прав существующих таблиц ядра. Каждая колонка либо названа в ядре как управляемая (`valid_to`/`ended_reason`, `last_qualified_at`, `state`/`revoked_at`/`revoke_reason`), либо является служебной отметкой наблюдения (`last_seen_at`).

## 10. Тесты

| Файл | Что доказывает |
|---|---|
| `apps/api/tests/p07-continuation-unit.test.ts` | Календарная арифметика: 31 января + 1 месяц → 28/29 февраля; 31 августа + 6 → последний день февраля; равенство порогу = отсутствие; разные длины месяцев; `T0` в UTC |
| `apps/api/tests/p07-continuation-db.test.ts` | Б2 продолжает при открытой собственной заявке после порога. Б3 продолжает до порога и изолирует на пороге и после. Заявка с подходящим решением Б3 сохраняется без периода владения и без доступа к старой истории. Чужое решение, несовпадение digest, отзыв привязки и использование старого решения после Б4 отвергаются |
| `apps/api/tests/p07-continuation-conflict-db.test.ts` | Несколько кандидатов, привязка к другой идентичности, противоречивые подтверждения, отозванная привязка — каждая ветка отвергается отдельно; откат не оставляет привязки и активности |
| `apps/api/tests/p07-reissue-db.test.ts` | Перевыдача блокирует Б2 при открытой заявке; старая строка периода не изменена; новый абонент обслуживается отдельно; повтор прежнего доказательства даёт `BINDING_REVOKED` |
| `apps/api/tests/p07-link-confirmation-db.test.ts` | Б3.1: успех после порога неактивности, отказ ровно на границе окна и после, несовпадение ID или номера, повтор не расширяет права, отзыв привязки между вызовами, подмена целевого аккаунта |
| `apps/api/tests/p07-number-change-db.test.ts` | Г3: закрытие старого периода и открытие нового у той же идентичности, рост `binding_version`, конфликт занятого номера, две конкурентные замены дают ровно один успех, откат сохраняет прежний период |

```powershell
corepack pnpm run build
corepack pnpm run db:test-migrations
corepack pnpm run db:test-constraints
corepack pnpm exec vitest run apps/api/tests/p07-continuation-unit.test.ts
corepack pnpm exec vitest run apps/api/tests/p07-continuation-db.test.ts apps/api/tests/p07-continuation-conflict-db.test.ts apps/api/tests/p07-reissue-db.test.ts apps/api/tests/p07-link-confirmation-db.test.ts apps/api/tests/p07-number-change-db.test.ts
corepack pnpm exec vitest run apps/api/tests/p05-intake-http.test.ts apps/api/tests/p06-registry.test.ts
```

Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in; пропуск не засчитывается (ядро §14).

## 11. Расхождения с ядром

| № | Наблюдение | Что предлагается |
|---|---|---|
| Р1 | Ядро не описывает идентичность, чей номер занят другой идентичностью. Второй открытый период невозможен: `phone_identity_numbers_open_number_key` (ядро §1.2) это запрещает | Зафиксировать §3.6: изолированная идентичность без периода владения. Ядру это не противоречит — наличие периода у каждой идентичности не требуется |
| Р2 | Ядро §1.2 объявляет таблицы append-only, но Б3.1 и Г3 требуют смены состояния (`state`/`consumed_at`, `valid_to`/`ended_reason`, `state`/`revoked_at`/`revoke_reason`). Ядро §11 не содержит кода для «окно Б3.1 истекло» и «активность неизвестна» | Считать эти колонки «явно названными» по оговорке ядра §1.2 и ограничить их грантами §6; для двух ситуаций использовать `HISTORY_NOT_AVAILABLE` (404), не расширяя закрытый словарь |
| Р3 | Ядро не содержит календарной функции, хотя §10 п.5 требует расчёта в UTC с ограничением дня | Ввести `foundation.p07_add_calendar_months` (031) как единственную реализацию; 03 использует её же |
| Р4 | Ссылки ядра на `registry.ts:147-188` и `:703-707` для `CommandSpec`/`decide()` смещены: фактически это [:147-188](../apps/api/src/requests/workflow/registry.ts#L147) и [:703-738](../apps/api/src/requests/workflow/registry.ts#L703) | Уточнить номера строк в ядре; на решения 02 не влияет |

## 12. Открытые вопросы к владельцу

1. **Ручная проверка Б4.** Владелец утвердил менеджера города и обращение нового владельца как вход. До live нужно утвердить перечень материалов, достаточных для ручного решения, и правила хранения ссылки на проверку.
2. **Границы `N`.** 6 месяцев принято сценариями. Открыта верхняя граница настройки ([P07-OPERATIONS:56](P07-OPERATIONS.md#L56)).
