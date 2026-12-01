# Предварительный контракт REST API

**Актуализация P02-01:** действующие решения о web M/A, staff Telegram и клиентских каналах, а также общий проектный контракт и уровни проверок — [DECISIONS §21](DECISIONS.md#21-p02-01--модель-доступа-и-контракт-каналов). Исторические статусы этапа 0 ниже не описывают текущее состояние foundation; документальные контракты не означают готовые business endpoints. P02-02 принят с отложенной ручной TTY-проверкой, P02-03 разрешён; последующие подэтапы требуют отдельного разрешения.

**Исторический статус проектной основы:** этап 0, ревизия R3.2 от 19.11.2026 (owner decisions, география одной компании и уточнение tooling; историческая R3 ранее помечена R2.1); решения владельца и AS-MAX-01 зафиксированы в [DECISIONS §18/§20](DECISIONS.md), прочие технические детали — предложения. Это схема команд/DTO, не сгенерированный OpenAPI и не работающие endpoints. Приложение, миграции, регистрации ботов и отправка сообщений не выполняются; отдельный [Preflight P01](P01-PREFLIGHT.md) — документация будущего scope, не разрешение начать. Реальный OpenAPI 3.1, DTO, typed client и contract tests создаются после согласования соответствующего подэтапа. Источник — [ТЗ §13](../info/ТЗ.md); связаны [архитектура](ARCHITECTURE.md), [БД и state machine](DATABASE.md), [решения и доказательства доступа платформ](DECISIONS.md), [порядок реализации](ROADMAP.md).

R2 расширяет клиентский канал с Telegram до TG/VK/MAX с одной бизнес-логикой; Telegram Mini App и бот штатных сотрудников остаются отдельным staff-контуром. До утверждения R2 новые сценарии не считаются разрешением на реализацию. Существующие функциональные группы API и исходный TG-статус WAITING_TELEGRAM_LINK сохранены; WAITING_CHANNEL_LINK добавляется для VK/MAX, общий predicate `is_waiting_link` объединяет оба. Совместимость предполагается добавочной, с явным описанием legacy route aliases. Все3 способа равноправны, но публичный выбор ограничен admin A и фактическими B–D, клиентские операции — также E (§11.7). AS-MAX-01 принят для архитектуры и разработки общего core, admin UI, MAX adapter/binding и contract tests после отдельного разрешения на код. Регистрация/token не prerequisite P01 и других модулей; реальный MAX остаётся закрыт до registration/verification/moderation/credentials, technical readiness, live acceptance и нужной фазы E. Владелец подтверждённо самозанятый и резидент РФ; платформенное подключение отложено. Совместимость фактической конфигурации проверяется на позднем live этапе без повторного исследования/обсуждения юридических разрешений — [DECISIONS §20](DECISIONS.md#20-решения-владельца-r32). Сейчас работа только документационная.

## 1. Правила контракта

- Базовый путь `/api/v1`; HTTPS; JSON UTF-8, кроме загрузок/stream и provider webhook response protocols. Версия API независима от request ETag, версии плана визита и ревизии сметы.
- Frontend не обращается к PostgreSQL. REST-контроллеры, клиентские адаптеры TG/VK/MAX и staff Telegram handlers вызывают те же application commands. Цена, разрешённый переход и право доступа проверяются доменом; адаптер не содержит собственной логики статусов/сумм.
- UUID и публичный номер — строки. `amountMinor`, provider user/peer IDs и другие bigint — строки без арифметики JavaScript Number. `providerSubject` opaque string, уникальный вместе с `provider`; формат одного провайдера не навязывается остальным. Валюта явно в DTO; правила/валюта подтверждаются Q06. Количество — decimal string с whitelist единиц/точности.
- Instants — ISO 8601 с offset, нормализация UTC; локальная дата/время смены отдельными полями плюс IANA timezone и city version. Не принимать неоднозначное «2026-... 10:00» без зоны для визита. API возвращает plan `visitTimezone` snapshot, а до плана — request/F intake city snapshot; скрытой company ENV/browser timezone нет.
- DTO allowlist; неизвестные поля, недопустимая сортировка/enum, лишние `price`, `status`, `customerId`, provider identity в публичной форме отклоняются. Серверный total единственный нормативный.
- Список: `{items, pageInfo:{nextCursor,hasMore}}`; cursor opaque, стабильная сортировка `createdAt,id`; calendar queries — ограниченный `from/to`. Лимит/максимальный диапазон конфигурируются и документируются в OpenAPI. Фильтры/поиск валидируются; телефон не помещать в URL query для логируемого поиска — отдельный POST search.
- Обычный успех: `{data, meta:{requestId}}`; отсутствие содержимого — 204. Ошибка: `application/problem+json` с безопасными `type,title,status,code,requestId,errors[{field,code,message}]`; не возвращать stack, SQL, токены или echo PII. Чужой ресурс — согласованное 404 без раскрытия существования; недостаточная capability внутри доступной области — 403.
- `201` create, `200` read/command result, `202` durable async receipt (не признак завершения доставки/переноса/отмены), `204` logout; `400` syntax, `401` missing/expired auth, `403` permission, `404` unavailable resource, `409` business conflict, `412` stale If-Match, `413` upload size, `415` type, `422` semantic validation, `428` required version missing, `429` throttled, `503` unavailable. Webhook использует отдельный provider response protocol; UI ACK не является доменным успехом.
- DTO с ПД, F/auth/link/action responses и приватные projections возвращают `Cache-Control: no-store`; proxy/SSR не кеширует их публично. Токены и payload с ПД не включаются в query логируемых внутренних API. Provider deep link неизбежно несёт короткий opaque nonce, но не ПД и не credential доступа к заявке.

### Примеры кодов ошибок

`VALIDATION_FAILED`, `CONSENT_VERSION_STALE`, `CITY_CONTEXT_INVALID`, `CITY_CONTEXT_STALE`, `CITY_SCOPE_MISMATCH`, `CITY_CHANGE_REQUIRES_NEW_REQUEST`, `CITY_MEMBERSHIP_REQUIRED`, `SERVICE_AREA_REVIEW_REQUIRED`, `NO_SUITABLE_CAPACITY`, `SCHEDULE_CONFLICT`, `VERSION_CONFLICT`, `TRANSITION_NOT_ALLOWED`, `CHANNEL_LINK_REQUIRED`, `CHANNEL_OPTIONS_CHANGED`, `CHANNEL_OFFER_DISABLED`, `CHANNEL_NOT_READY`, `CHANNEL_PROOF_REQUIRED`, `CHANNEL_PROOF_STALE`, `CHANNEL_ORIGIN_REQUIRED`, `IDENTITY_CONFLICT`, `CHANNEL_PERMISSION_REQUIRED`, `CHANNEL_BLOCKED`, `CHANNEL_PREFERENCE_STALE`, `PHONE_PERMISSION_REQUIRED`, `LINK_EXPIRED`, `LINK_ALREADY_USED`, `LINK_CLAIM_REQUIRED`, `LINK_SESSION_MISMATCH`, `LINK_CONFIRMATION_REQUIRED`, `LINK_CANDIDATE_CHANGED`, `ACTION_EXPIRED`, `ACTION_STALE`, `APPOINTMENT_VERSION_STALE`, `APPOINTMENT_CONFIRMATION_REQUIRED`, `CANCELLATION_REVIEW_REQUIRED`, `QUOTE_VERSION_STALE`, `QUOTE_EXPIRED`, `QUOTE_NOT_APPROVED`, `PRICE_NOT_CONFIGURED`, `ADJUSTMENT_LIMIT_EXCEEDED`, `REPORT_QUOTE_MISMATCH`, `PAYMENT_REFERENCE_MISMATCH`, `CONTACT_MODE_FORBIDS_CALL`, `FILE_NOT_READY`, `IDEMPOTENCY_KEY_REUSED`, `EMPLOYEE_INACTIVE`, `CONFIGURATION_INCOMPLETE`.

`TELEGRAM_LINK_REQUIRED` сохраняется для Telegram-specific response/совместимого alias, `CHANNEL_LINK_REQUIRED` добавляется для generic API и других провайдеров. Это не переименование WAITING_TELEGRAM_LINK. Значения примеров не заменяют OpenAPI enum после утверждения.

## 2. Auth, идемпотентность и concurrency

Обозначения: **P** — публично; **F** — ограниченная web form/request-сессия; **C** — проверенный клиент через любой разрешённый клиентский канал; **T** — активный мастер; **M** — менеджер с capability; **A** — администратор; **W** — проверенный webhook конкретного `channel_connection`. Ни один endpoint не доверяет роль/ID из frontend.

- CRM: server session cookie `HttpOnly/Secure/SameSite`, CSRF token/header для mutating requests, Origin check и allowlist CORS. SSR не является источником permissions.
- Staff Mini App: raw signed Telegram `initData` только в POST body auth exchange; проверка подписи/свежести/active employee. Короткая отзываемая bearer session в памяти, не long-lived localStorage token. Выход/блокировка отзывает сессию. Это не клиентская авторизация VK/MAX.
- F: random opaque browser secret в защищённой cookie, hash на сервере; trusted server-side `intake_city_id/intake_city_version_id` фиксируется при создании F. Только собственная незавершённая форма/созданная заявка и её linking/upload/fallback; city из body/query не заменяет этот context. F не даёт список всех заказов клиента. CSRF применим и к F. Public номер не credential. GET собственной заявки возвращает ETag заявки для последующих **V** операций.
- C: не клиентский password-based web login. Client commands требуют проверенные `channel_endpoint` (provider+connection+subject) и действующую привязку `endpoint_binding` к `phone_identity`, действующий `request_channel_grant` и policy конкретного действия. `request_channel_origins` — происхождение заявки; совпавший account/телефон не объединяет разных customers и не выдаёт все их заявки. Короткий scoped web action при необходимости привязан к конкретным request/action/endpoint и отдельно согласован; общего кабинета он не создаёт.
- В таблицах **I**: `Idempotency-Key` обязателен для команды. Scope = authenticated principal либо F session + operation; для C также endpoint и request. Key не передаёт ПД. С тем же key и тем же canonical body возвращается прежний результат/ссылка на него; с другим body — 409. Проверка прав повторяется и для replay, чтобы не раскрыть ПД после отзыва доступа. Идущий запрос — documented pending/409 retry, не параллельный второй write.
- **V**: требуется `If-Match` с ETag доступного агрегата; отсутствие — 428, stale — 412. В F binding/preference/contact commands это ETag **заявки**, полученный из GET `/public/request-session`; GET link возвращает его в DTO и отдельный link ETag при необходимости. Команды appointment содержат `expectedPlanVersionId`, а связанные изменения заявки — `expectedRequestVersion`; quote/report commands содержат ожидаемую ревизию. Полный набор проверяется атомарно, не по последовательно устаревающим чтениям.
- Для C строки **I,V** обозначают обязательный эквивалент этих guards в adapter/application command: provider не обязан присылать наши HTTP Idempotency-Key/If-Match. Idempotency/action ID и expected versions восстанавливаются из серверного opaque action mapping; authenticated scoped web REST action обязан передать обычные headers. Открытого passwordless C REST login эти таблицы не создают.
- Идемпотентный повтор проверяется до конфликтующего stale-version отказа для собственного прежнего результата, но после Auth/актуального доступа. Provider update dedupe, одноразовый action token и идемпотентность доменной команды — разные уровни, ни один не заменяет остальные. Успешный QUESTION потребляет только свой action, не соседнее APPROVE той же действующей сметы; terminal решение/новая версия отзывает устаревшие действия.
- Создание, назначение, перенос, подтверждение визита, отправка/решение сметы, report submission, payment event, cancellation, linking/preference/revoke используют идемпотентность. Кнопки содержат короткий opaque action ID: серверный mapping связывает endpoint, request, entity/version, действие, expiry, permission epoch. В payload нет цены, адреса, телефона или bearer-доступа к заявке.
- Лимиты входа/форм/слотов/upload/token refresh, размеры body/периоды выборок задаются до релиза. IP rate-limiting данные не сохраняются бессрочно и не попадают в бизнес-аналитику.

## 3. Публичный сайт и формы

Все пути в таблицах относительны `/api/v1`.

| Метод / путь | Доступ | Контракт / ограничения |
|---|---|---|
| GET `/public/site` | P | Разрешает trusted site city context: cityId/cityVersionId, display name/timezone/локальные контакты/часы, published COMPANY/CITY FAQ/зоны/Авито/legal URLs с provenance. V1 SINGLE_CITY без selector; невалидная active/primary конфигурация → CONFIGURATION_INCOMPLETE; без secrets/черновиков/имён сотрудников |
| GET `/public/appliance-categories` | P | Активные четыре категории, порядок, расширение только через справочник |
| GET `/public/brands?categoryId=...` | P | Активный справочник; свободная модель разрешена |
| GET `/public/faults?categoryId=...` | P | Симптомы выбранной категории + «Другая неисправность» |
| GET `/public/prices?categoryId=...` | P | Ranges/disclaimer/диагностика/выезд только resolved city, cityVersionId/asOf; нет global/city price fallback и внутренних закупочных/неопубликованных позиций |
| GET `/public/service-areas` | P | Resolved city, опубликованные service area versions, optional реальные administrative districts и advisory FULL/PARTIAL mapping; район не proof адресного покрытия, не адреса клиентов |
| GET `/public/reviews` | P | Только опубликованные подтверждённые отзывы Авито, excerpt/date/rating nullable/original URL |
| GET `/public/legal-documents/{kind}` | P | Текущая версия и текст/URL, effective date, checksum |
| GET `/public/customer-channels?purpose=REQUEST_CONFIRMATION` | P | Только current published A-enabled **и** B–D-ready способы для fixed purpose bundle; items optionVersionId/provider/label/displayOrder/supportedActions (только public enum), catalogVersion/evaluatedAt; никаких unavailable rows, credentials или внутренних connection IDs. Details §11.7; отсутствие E до привязки не подделывается |
| POST `/public/form-sessions` | P | Создать F без имени/телефона; сервер фиксирует intakeCityId/intakeCityVersionId из trusted site context, выдаёт CSRF context/TTL/квоты и city display snapshot; city override rejected, не customer registration |
| POST `/public/form-session/consents` | F, I | Явное согласие текущей версии → immutable evidence для upload/submit; не создавать клиента до достаточных данных, связать evidence с customer/request при submit |
| POST `/public/coverage/check` | F | City из F; до согласия optional districtId того же city, полный адрес лишь после consent evidence. District/FULL/PARTIAL mapping только advisory; → IN_ZONE/OUTSIDE/REVIEW с assessment/areaVersion/reason, без ложного proof и body logging |
| POST `/public/availability/search` | F | category/fault/optional district/date range/urgency в F city → calculatedAt, city/version, explicit timezone, possible windows, `isGuaranteed:false`, manualPreferenceAllowed/express feasibility; без телефонов/ФИО/roster |
| POST `/public/price-preview` | F | category/fault/window/urgency → F city price/rule versions, компоненты/диапазон/неизвестная цена/disclaimer и policy version; нет global/city fallback, не финальная смета |
| POST `/public/callback-requests` | F, I | name, phone, optional configured CITY-only callbackIntervalId/comment (timezone из intake city, без company fallback), consent version+acceptance и explicit PHONE → request number/CALLBACK_REQUIRED/safe receipt. Сервер записывает NOT NULL cityId/intakeCityVersionId из F даже без адреса |
| POST `/public/repair-requests` | F, I | Полный submit DTO ниже → request number, WAITING_TELEGRAM_LINK для TG / proposed WAITING_CHANNEL_LINK для разрешённых VK/MAX, либо согласованный phone-route; безопасный receipt, только после согласия |
| GET `/public/request-session` | F | Receipt своей заявки, безопасный status/next action, binding/preference state и ETag заявки; не детализация чужих заявок |
| POST `/public/request-session/channel-links` | F, I,V | `{provider}` → linkId, expiry, deepLink/pairing challenge, безопасный state; для новой selection provider/connection проверяются по текущим A–D, для уже committed заявки — по сохранённой option revision и actual B–D (не позднему A-off); старый неиспользованный token того же scope отзывается |
| GET `/public/request-session/channel-links/{id}` | Исходная F | PENDING/CLAIMED/CONFIRMED/EXPIRED/REVOKED, ограниченный candidate identity для явной проверки, expiry и requestVersion; ни адреса, ни сметы через provider claim |
| POST `/public/request-session/channel-links/{id}/confirm` | Исходная F, I,V | Явное подтверждение candidate+pairing challenge, проверка current claim и ownership F; только здесь создаётся request grant |
| GET/PUT `/public/request-session/channel-preferences` | F; PUT I,V | Версия primary endpoint и ordered fallback со scope/purpose; выбрать можно лишь собственные verified grants; PHONE требует отдельного явного разрешения |
| POST `/public/request-session/channel-permissions` | F, I,V | Application opt-in/revoke с версией текста/purpose/evidence; не подделывает technical platform allow |
| POST `/public/request-session/channel-grants/{id}/revoke` | F, I,V | Отзыв собственного request grant, invalidate action tokens/epoch, проверить потерю contact route и показать next action |
| POST `/public/request-session/phone-permissions` | F, I,V | Явное GIVEN/REVOKED разрешение звонка с purpose/evidence; никогда не устанавливается таймером или ошибкой отправки |
| POST `/public/request-session/telegram-link` | F, I,V; legacy alias | Только TG alias canonical channel-links; те же CLAIM→исходная F confirm guards, grant из одного Start не выдаёт |
| POST `/public/request-session/contact-mode` | F, I,V; compatibility | Явный запрос phone fallback с основанием/подтверждением; переводит в canonical preference+PHONE permission event, сохраняет подробные данные; переход Q02 требует согласования |

Нет `GET /requests/by-number/{number}` без авторизации, публичного поиска по телефону и публичного endpoint «привязать переданный provider ID». При недоступном backend форма не показывает успешную отправку. Данные между шагами сохраняются в памяти формы; персистентное локальное хранение ПД не включать без политики. Сеть оборвалась после commit — повтор с прежним idempotency key.

### Submit DTO (структура без вымышленных бизнес-значений)

- `appliance`: `categoryId` required; `brandId`, `modelId`/`modelText`, `approximateAge` optional.
- `fault`: выбранные `faultIds`, `otherDescription`, `description`, `errorCode`; требования обязательности текста/числа симптомов Q16. Связь fault↔category проверяет сервер.
- `address`: `street`, `building`; optional `districtId` того же F city, `apartment`, `entrance`, `floor`, `intercom`, `accessNotes`. Город/версия берутся сервером из trusted F и возвращаются read-only; raw `cityId/cityVersionId/city` не выбирают город. District/mapping — advisory; сервер фиксирует immutable address snapshot с city/area versions, display strings/timezone и coverage assessment.
- `preferredVisit`: `date`, `windowStart/windowEnd` с timezone или `manualPreference`; `availabilityCalculationId` informational, не reservation. Пустые окна не блокируют запрос ручного согласования.
- `urgency`: NORMAL/EXPRESS; `contact`: name, normalized phone input, ровно один выбранный messenger provider из public offers либо отдельный PHONE callback путь. `channelSelection:{optionVersionId,catalogVersionId,purpose}` обязателен для no-call intake; сервер проверяет один выбор по current A–D. No-call действует для TG/VK/MAX. Selection сохраняет immutable request preference до binding, но ещё не выдаёт grant/opt-in/platform permission. Fallback добавляется позднее явно, не массивом обязательных способов формы. Срочность не гарантирует прибытие.
- `attachments`: только READY file IDs этой F session; в лимитах опубликованной upload policy.
- `consent`: document version IDs, explicit accepted bool для требуемого основания; маркетинг отдельно и необязателен. Если актуальная версия изменилась — показать новый текст, не принимать молчаливое обновление. `phonePermission` отдельно и только при явном выборе.

Окончательный server result не содержит произвольной суммы и не считается подтверждением времени. Для phone repair заявок маршрут/стартовый статус отдельно согласовать; базовые клиентские пути — короткий callback и подробный no-call. Для TG сохраняется WAITING_TELEGRAM_LINK и точный исходный сценарий №3; для VK/MAX предлагается дополнительный WAITING_CHANNEL_LINK. Проверки общей очереди используют `is_waiting_link`, не переписывают TG-код. Новые enum/rollout утверждаются вместе с [state machine](DATABASE.md#7-state-machine-заявки).

**Предложение порядка согласия/файлов Q02:** шаг 2 выбирает локальные File objects, но не загружает их. В финальном шаге клиент подтверждает документ → `/public/form-session/consents` фиксирует evidence → upload/scan файлов → submit связывает consent и files с заявкой → безопасный binding канала. До consent полный адрес не отправляется в coverage check; район допустим для предварительной оценки. В R2 можно отдельно утвердить раннее узкое согласие purpose=ADDRESS_COVERAGE до ввода полного адреса на сервере: та же consent API фиксирует отдельную версию/evidence+cleanup, а финальное согласие на заявку остаётся самостоятельным. Ранняя загрузка/серверный draft с ПД требуют своего основания и retention. Ручной district-only вариант разрешён исходным ТЗ и не объявляется его нарушением; раннее address consent — проектное улучшение Q02, не уже принятое обязательство. Ошибка upload/coverage сохраняет форму/evidence без ложного успеха заявки.

### 3.1. Городской контекст и инварианты

Одна компания, не multi-tenant система. Каноническая схема — [DATABASE §3.8](DATABASE.md#38-география-одной-компании-основа-будущих-городов-r32), архитектурная ответственность — [ARCH §2.1](ARCHITECTURE.md#21-география-одной-компании-и-исторический-городской-контекст). V1 SINGLE_CITY требует ровно один configured ACTIVE/primary город как readiness rule, без постоянного max1 DB constraint и без публичного выбора города. `GET /public/site` разрешает server-trusted context; F фиксирует `intake_city_id/version`. Ноль/несколько active при SINGLE_CITY → CONFIGURATION_INCOMPLETE, а не первый найденный город. Параметры/headers/body с произвольным city ID не обходят server context; в staff API city определяется доступной scope и проверяется против объекта на каждой команде.

Callback и repair request всегда создаются с NOT NULL cityId/intakeCityVersionId. Если city из F выключен/закрыт для новых intake до первого submit — CITY_CONTEXT_STALE, не silent reassignment на новый primary; новый выбор формы требует нового trusted context. Replay committed submit возвращает прежний snapshot/result после auth. `request.cityId` lifetime immutable; адрес можно исправить внутри того же города versioned командой с coverage/replan/reconfirm guards. Ошибка города требует явной staff cancel/correct policy и **новой linked request** с reason/audit и повторной проверкой contact grants/consent по policy; PATCH city запрещён. Existing address snapshot содержит city/area version IDs плюс скопированные city/district/area display strings/timezone/assessment; переименование/архивация справочника не изменяет старые request/plan/accepted quote DTO.

Appointment и каждая plan version принадлежат request city через composite FK; план хранит visitTimezone/cityVersion/address/zone/policy snapshots и UTC instants. City/zone/district refs и coverage join проверяются same-city. Optional administrative district и FULL/PARTIAL M:N mapping к **версии service area** — подсказки для ручной адресной оценки, не proof IN_ZONE, GIS/геокодирование/полигоны не добавляются. При overlap фиксируется одна actual service zone с evidence.

Assign/reschedule требуют текущих technician city membership **и** zone grant на нужный период, specialty, shift/readiness и глобальной capacity. Lock key = technician ID, не `(technician,city)`; UTC reservations/schedules всех городов, global presence и GLOBAL/CITY exceptions учитываются вместе. Смена/отзыв membership использует тот же lock и не удаляет существующие визиты: conflict/attention+явный manager replan. Межгородские travel blocks/права/UI нужны перед активацией второго города позднее.

Stable catalog items и semantic rules общие, monetary versions и public estimates — cityId NOT NULL; exclusion period scoped `(city,item/rule)`, без global/city fallback. `quote.cityId=request.cityId`; calculation context использует current plan timezone snapshot (до плана — explicit intake context). Другой city price/rule version отвергается; accepted monetary snapshot immutable. Уведомления отображают plan timezone либо intake snapshot, jobs due_at UTC; callback intervals имеют только CITY scope и timezone intake city, без company fallback. Analytics/report projections возвращают selected city/timezone/basis/asOf, общие multi-city periods определяются отдельным поздним контрактом.

Company settings — legal identity/security/retention/channel policies/primary city ref; local contacts/hours/timezone только в service_city_versions. Существующие content blocks/revisions имеют COMPANY/CITY scope и provenance, без duplicate city_content. Общие TG/VK/MAX bots и A–E каталог остаются company-wide, city action выводится из request mapping. Географические административные endpoints описаны в §12: P03 structure, P04 prices, P05 intake, P09 scheduling; P01 только documentation/application ports+synthetic FK proof без domain geography tables. G01–G07 остаются вложенными assertions в существующих X/N/DoD, сохраняя исходные25 и общие69 IDs.

## 4. Файлы

**Внутренний synthetic P03-04:** приняты A (`7d92122`, no-byte `RESERVED→CANCELLED`) и B1+B2 (`e44fae8`, приватный `QUARANTINED`); C/D/E технически завершены (полный Astra A→E — PASS), приняты владельцем и зафиксированы в `dd87cb4`; см. [актуальный статус P03-04 и evidence](P03-04CDE-CONTRACT.md#6-current-status-and-evidence). Ни один маршрут таблицы ниже не реализован: нет HTTP/DI wiring, signed URL, staff grants или customer intake. Q02/Q12/Q13/Q16 открыты, реальные ПД и production не разрешены.

- A reserve/read/cancel используют доверенный raw F proof, explicit RC, обязательную reviewed policy и точное текущее GIVEN для обычного чтения/резервирования. После D freeze или non-ACTIVE runtime A read/exact replay отказывают `CONFLICT`; cancel остаётся отдельной минимальной квитанцией из пяти полей, а не metadata path.
- B регистрирует durable attempt и dispatch перед IO, проверяет полный GET и exact reauthorization; квитанция означает только `QUARANTINED`. C выдаёт из processing только `{intentId, completed:true}`, метаданные READY — через отдельную проверку access policy; поток проверяет digest до первого байта и авторизацию на каждую bounded порцию. JPEG/PNG/WebP без анимации могут стать READY; PDF остаётся в карантине, видео и анимация не допускаются.
- Новые B/C команды и их replay запрещены вне исходной ACTIVE epoch 1 (`NOT_CONFIGURED` для restored ACTIVE epoch 2+); legacy B без runtime row допускается на полной схеме. После copy-only restore остаются только чтение/удаление скопированных объектов под текущей властью; новый no-byte A intent не открывает B/C.

| Метод / путь | Доступ | Назначение |
|---|---|---|
| GET `/public/upload-policy` | P | Разрешённые типы/размеры/количество, без закрытых настроек |
| POST `/files/upload-intents` | F/T/M/A, I | purpose + expected metadata → fileId и краткий upload mechanism; лимит в сессии/заявке, проверка ownership |
| POST `/files/{id}/complete` | Владелец, I | Подтверждение загрузки; сервер проверяет объект и переводит в quarantine scan, клиент не назначает READY |
| GET `/files/{id}` | Уполномоченный | Metadata/status, без object credentials |
| POST `/files/{id}/access` | Уполномоченный | Повторная проверка request/assignment/time → short-lived signed URL либо stream ticket, `Cache-Control:no-store` |
| DELETE `/files/{id}` | Владелец pending / M/A | Отвязать/запросить удаление по retention, не каскадное удаление доказательств; audit |

Предпочтительный публичный upload на старте — ограниченный backend streaming в приватный quarantine с подтверждением фактических байтов; presigned PUT допускается при enforceable size/type/CORS/quota и последующей проверке. Непроверенный объект не публикуется. Download URL не хранится в request snapshot и не логируется proxy. UUID файла не credential. Клиентские вложения не пересылаются автоматически ни в TG, ни в VK/MAX: отдельный разрешённый scoped web action проверяет тот же grant и legal/security policy.

## 5. Auth и сотрудники

**Реализовано в P02:** серверные роли, права, назначения, CRM и Telegram self-service. Действующие методы, тела, ETag и коды отказов приведены в [контракте RBAC](RBAC.md#http-api). Ниже перечислены также проектные маршруты будущих модулей; наличие строки не означает реализацию.

| Метод / путь | Доступ | Назначение |
|---|---|---|
| POST `/auth/login` | P, rate limit | login/password → server cookie, безопасная общая ошибка входа |
| POST `/auth/logout` | Auth, CSRF | Отзыв текущей сессии |
| POST `/auth/session/renew` | Auth, CSRF | Rotation/renew в пределах policy, не бессрочный refresh |
| GET `/auth/me`, GET `/access` | Web-сессия | `/auth/me` + `X-Auth-Request: 1` возвращает identity и CSRF; `/access` возвращает только собственную действующую RBAC-роль и список прав для UI |
| POST `/auth/password/change` | Web user, V | Проверка текущего credential, Argon2id, отзыв остальных sessions |
| POST `/auth/telegram-miniapp` | P, rate limit | Raw initData → проверенная staff session; неизвестный/уволенный Telegram user не регистрируется автоматически |
| GET/POST `/staff` | `staff.read` / `staff.create` | Список / создание заранее учтённого сотрудника; сервер ограничивает тип цели, пароль не создаётся |
| GET/PATCH `/staff/{id}` | `staff.read` / `staff.update` | Карточка / изменение только `displayName`; PATCH требует ETag |
| GET/PATCH `/staff/self`, POST `/staff/self/deactivate` | соответствующие `staff.self.*` | Только владелец; канальный вариант Mini App: `/telegram/staff/self` |
| POST `/staff/{id}/telegram-invitations` | M/A+staff.link, I | Временный токен для заранее созданного активного сотрудника; отдельный namespace, Telegram auth proof плюс intended employee proof/контролируемое подтверждение менеджером; один пересланный invite и валидный Telegram ID не доказывают employment identity |
| POST `/staff/{id}/deactivate` | `staff.deactivate`, V | Деактивация без удаления истории, обе сессии теряют силу; защита последнего ADMIN |
| PUT `/staff/{id}/role` | `staff.role.assign`, V | Изменение основной роли активной цели. Маршрута индивидуальных grants нет |
| GET/POST `/roles`, GET/PATCH `/roles/{id}`, GET `/permissions`, PUT `/roles/{id}/permissions`, POST `/roles/{id}/archive` | По действию; изменения только SYSTEM ADMIN | [Точные URL, DTO и ограничения](RBAC.md#http-api) |
| GET/PATCH `/technicians/{id}/profile` | M/A; T только self GET | Специализации, районы, готовность; проверка approved skills |
| GET `/technicians/{id}/summary` | M/A+schedule.read в GLOBAL/CITY scope; T self redacted | Загрузка, текущие/исторические визиты, repairs/debt/report metrics с selected city/period/timezone/basis/asOf/definitionsVersion; global capacity не теряется при city projection, PII только при отдельном праве/времени доступа |

Нет открытой регистрации мастера/админа. Password reset/первый администратор — защищённая административная процедура с runbook; не фиктивная ссылка без настроенного канала. Клиентская account/customer link не выдаёт staff access даже при том же Telegram subject; деактивация сотрудника отзывает staff sessions независимо от его клиентских grants.

Technician summary различает плановые занятые интервалы/буферы, фактическое выполнение, число визитов и число заказов; не называет всё это «ремонтами». История переназначений остаётся, но прежний мастер не получает старый полный адрес/телефон из summary. Метрики денег обозначают отмеченные платежи, не банковскую выручку; определения Q14 открыты.

## 6. CRM, клиент и команда заявки

| Метод / путь | Доступ | Назначение / guards |
|---|---|---|
| GET `/crm/dashboard` | M/A+requests.read в доступном GLOBAL/CITY scope | Серверные counts/очереди/alerts с selected city/timezone/basis/asOf/definitionsVersion/appliedFilters и ссылками на те же списки; v1 серверный primary context без multi-city UI |
| GET `/requests` | M/A в доступном city scope | Пагинация/фильтры period/status/category/urgency/technician/area/source/contactMode/provider/payment/alert в server-validated city; одинаковые определения с dashboard, cross-city staff filters позже |
| POST `/requests/search` | M/A+customer.pii.read | Поиск по имени/телефону/номеру в body; no request body logging |
| POST `/requests` | M/A+requests.create в доступном city scope, I | Ручной приём: validated staff city context/version обязателен даже callback, основание обработки/режим связи/source; v1 primary city, произвольный raw city ID не расширяет scope |
| GET `/requests/{id}` | M/A; T в назначении | Role-specific projection, request ETag, stable appointmentId/currentPlanVersion, accepted/pending quote и balance, scoped PII |
| PATCH `/requests/{id}/details` | M/A в request city scope, I,V | Непрайсовые данные/reason, новая contact/address snapshot **в том же городе**; cityId/intakeCityVersion mutation rejected→CITY_CHANGE_REQUIRES_NEW_REQUEST. После назначения общие dispatch locks/recoverage/recheck/new plan version/reconfirm |
| POST `/requests/{id}/commands/start-review` | M/A, I,V | NEW/CALLBACK_REQUIRED → MANAGER_REVIEW |
| POST `/requests/{id}/commands/convert-callback` | M/A, I,V | Дополнить технику/адрес/время, сохранить customer и public number |
| POST `/requests/{id}/commands/ready-for-dispatch` | M/A, I,V | Проверить required fields/coverage/contact → WAITING_ASSIGNMENT |
| POST `/requests/{id}/commands/change-contact-mode` | M/A после доказанного решения клиента, I,V | Записать versioned preference и evidence; запрет звонка не становится разрешением по желанию менеджера |
| POST `/requests/{id}/commands/cancel` | M/A; C через scoped domain action, I,V | Отмена заказа отдельно от отмены визита: reason, текущая стадия, approved costs/work/debt; поздний STOP требует review, не скрытый setStatus |
| POST `/requests/{id}/commands/create-revisit` | M/A, I,V | Новый linked request, warranty claim/политика, не reopen CLOSED |
| POST `/requests/{id}/commands/close` | M/A, I,V | Конкретные quote/report/payment versions, проверка, reason по исключениям |
| POST `/requests/{id}/commands/return-to-work` | M/A, I,V | Только утверждённые state targets с обязательной причиной Q04 |
| GET `/requests/{id}/events` | M/A; T redacted own | Хронология содержит `version`, `command`, `actorKind`, `createdAt`. Для `actorKind=C` она также содержит `actorChannel` (`TG`, `VK` или `MAX`). |
| GET/POST `/requests/{id}/comments` | M/A; T только TECHNICIAN | Default INTERNAL, явная staff visibility; клиентские сообщения отдельно |
| GET/POST `/requests/{id}/messages` | M/A | Клиентская переписка/ответ через выбранный разрешённый TG/VK/MAX endpoint; текст не попадает в internal comment; выбор адресата/цели серверный |
| GET `/customers` и GET `/customers/{id}` | M/A+customer.read | История обращений, адреса/контакты redacted без pii capability |
| PATCH `/customers/{id}` | M/A+customer.manage, V | Исправление canonical данных, не правка исторических snapshots/verified identity links |
| GET/POST `/customers/{id}/addresses` | M/A+customer.manage | Адресная книга, не прямое изменение назначенного или закрытого заказа |

Общего `PATCH /requests/{id} {status,total,technicianId,cityId}` нет. Исправление ошибочного города — explicit staff cancel/correct workflow с reason/audit и новой linked request через validated intake; `previousRequestId/correctionReason` не копируют grant/consent/accepted quote без проверки policy. Возможные actions в GET DTO — подсказка UI, окончательная проверка в command. Блокировка/переназначение немедленно меняет policy старого мастера. Для смены адреса после выезда/начала выполнения нужен согласованный dispatch/review workflow с сохранением старых actuals; обычный details PATCH возвращает conflict, а не переносит выезд на новый адрес задним числом.

Dashboard и filtered list согласуют `asOf`/snapshot context: кликабельная ссылка передаёт разрешённые фильтры и context, сервер либо читает тот же ограниченный snapshot, либо явно возвращает новый asOf и пересчитанные counts. Очереди неподключённых/ожидающих клиента заявок выделены отдельно; нельзя смешивать их с готовыми к назначению. DTO раскрывает определения каждого показателя и safe filter route; пользовательские URL/PII в ссылках не принимаются.

## 7. Расписание и диспетчеризация

| Метод / путь | Доступ | Назначение |
|---|---|---|
| GET `/scheduling/calendar` | M/A+schedule.read в city scope; T self projection | day/week interval, technician filter, city/timezone/asOf и current plan/смены/блокировки; global conflicts учитываются даже при city projection |
| GET/POST/PATCH `/technicians/{id}/schedules[/{scheduleId}]` | M/A+schedule.manage в GLOBAL/CITY scope; T self GET | CityId/cityVersion/timezone snapshot, локальные времена/периоды, current membership; I на create/V на change, общий **глобальный tech lock** с dispatch |
| GET/POST `/technicians/{id}/exceptions` | M/A+schedule.manage в соответствующем scope; T self GET | Явный GLOBAL(cityId null) либо CITY(cityId required); approved leave/block intervals, тот же global tech lock, не скрытое локальное presence |
| POST `/technician/availability-requests` | T, I | Запрос недоступности/отпуска/изменения, не самовольная смена |
| POST `/technician/presence` | T self, I,V | Глобальная фактическая недоступность/reason; общий tech lock во всех city, новые назначения исключаются, текущие создают alert |
| POST `/availability-requests/{id}/decision` | M/A, I,V | approve/reject, проверка влияния на существующие визиты |
| POST `/requests/{id}/dispatch/candidates` | M/A+dispatch.manage в request city scope | Current city membership+zone grants/skills/shift/readiness и global UTC capacity, reasons/computedAt/next window; другой city grant не квалификация |
| POST `/requests/{id}/appointments` | M/A+dispatch.manage в request city scope, I,V | Stable appointment/immutable plan с request city, cityVersion/visitTimezone/address/zone/window/buffers/policy snapshots; same-city FK, transactional global tech capacity/qualification check |
| GET `/appointments/{id}` | По request access | stable id, currentPlanVersionId, sequence, immutable plan projection, actual lifecycle, technician/customer confirmations и allowedActions |
| GET `/appointments/{id}/versions` | M/A; T own redacted | История plan snapshots/reservation release/reason; прежние версии не переписываются |
| POST `/appointments/{id}/reschedule` | M/A, I,V | expectedPlanVersionId+новый план/reason; stable appointment сохраняется только до departure, новая version, recheck; release+reserve атомарно, прежняя бронь остаётся при fail |
| POST `/appointments/{id}/revoke` | M/A, I,V | Причина/release текущей reservation, влияние на заявку по state machine; не удаление версии или actuals |
| POST `/appointments/{id}/acknowledge` | Назначенный T, I,V | Receipt конкретной current plan version, не принятие другой версии; дедлайн не снимает назначение автоматически |
| POST `/appointments/{id}/decline` | Назначенный T, I,V | Только не начатый current plan: reason/alert/release; первичный visit→WAITING_ASSIGNMENT, return при WAITING_PARTS/PAUSED сохраняет stage. Начатый visit только safe-stop, не прямой decline |
| POST `/appointments/{id}/confirmations` | C через verified action; M/A phone evidence, I,V | `ConfirmAppointment(appointmentId,planVersionId)`; phone-record только при явном разрешении звонка; не подтверждает смету |
| POST `/appointments/{id}/change-requests` | C через verified action; M/A recorder, I,V | `RequestReschedule(appointmentId,planVersionId,preference,reason)` → pending request; клиентский запрос сам не бронирует и не меняет current plan |
| POST `/appointments/{id}/cancellations` | C через verified action; M/A, I,V | `CancelAppointment(appointmentId,planVersionId,reason)`; до выезда отменяет будущий визит/release, после выезда возвращает explicit pending STOP/review |

### Идентичность, версии и подтверждение визита

Дополнительный физический визит после завершённого/остановленного не создаётся reschedule старого started plan: `POST /requests/{id}/appointments` принимает validated predecessorAppointmentId и purpose PARTS_RETURN/PAUSED_RETURN/CONTINUATION, исполняя соответствующий PlanPartsReturn/PlanPausedReturn/WF command. Для reconciliation без новых физических работ используется `POST /work-reports/{id}/resubmit-reconciled` (T/M с I,V), с обязательным отсутствием активного visit/safe-stop guard из DATABASE §7. Это не generic setStatus.

`appointments.id` — стабильный идентификатор визита; `currentPlanVersionId` указывает на immutable `appointment_versions`. План содержит sequence, requestId/cityId, cityVersionId/visitTimezone, addressSnapshotId/serviceAreaVersionId, technicianId, arrivalWindow, plannedStart/end, buffers и scheduling policy snapshot. Composite FK гарантируют city плана/адреса = request city; runtime checks подтверждают current membership+zone grant, а capacity/tech lock глобальны. Фактические depart/arrive/start/finish events не редактируют прошлый план. Каждой версии соответствует не более одной `appointment_reservation`; после finish/cancel/supersede она released с историей. План, confirmations и reservation всегда проверяются на принадлежность одному request.

До выезда обычный перенос времени/мастера сохраняет stable id и создаёт новую версию. Назначение другого мастера/адреса/окна повторно проверяет coverage, смену, исключения, готовность и capacity с общими locks всех schedule mutations. Успешный перенос сбрасывает прежние technician acknowledgement и customer confirmation, выпускает новые actions; прежние actions отвечают `APPOINTMENT_VERSION_STALE` и не меняют состояние. Старый outbox тоже проходит current-version recheck перед доставкой. После начала фактического выезда/выполнения новая поездка оформляется новым appointment с predecessor link; прежние actuals/расходы/отчёты остаются у первоначального визита. Поздние изменения проходят review, а не обычный drag-and-drop.

Подтверждение клиента — самостоятельный versioned факт, не request status и не technician acknowledgement. `depart` требует current technician acknowledgement + current customer confirmation либо документированное phone confirmation с действующим явным разрешением звонка. При изменении плана обе стороны подтверждают новую версию. Customer confirmation не означает согласие на оплату любых работ, estimate approval не означает подтверждение времени.

Отмена **будущего первичного визита** клиентом освобождает reservation и по предлагаемому переходу ASSIGNED/TECHNICIAN_ACCEPTED возвращает заявку в WAITING_ASSIGNMENT. Отмена будущего return visit при WAITING_PARTS/PAUSED оставляет эту стадию и создаёт attention. Ни один случай не переводит весь заказ в CANCELLED и не обнуляет согласованные расходы/долг. После выезда `CancelAppointment` создаёт STOP_REQUESTED/pending review с manager alert и обязательным technician acknowledgement безопасной остановки; response содержит `outcome:PENDING_REVIEW`, `operationId` и safe next action. Нельзя ответить «отменено», пока работа/поездка продолжается. Финализация оценивает фактически выполненное, согласованные расходы и платёжные события; отдельная отмена заказа — команда §6. Поздний перенос после безопасного STOP_ACK завершает исходный визит и переводит заявку в proposed PAUSED; новый linked return appointment и обе confirmations не меняют request stage до отдельной Resume command. WAITING_PARTS используется только для запчастей. При STOP_REQUESTED разрешены read/reconcile/STOP_ACK; новые платные actions запрещены. Конкретные transitions/status names (включая PAUSED) — предложение Q19, утверждаются вместе с [матрицей state machine](DATABASE.md#7-state-machine-заявки).

Availability GET/search не создаёт гарантированную бронь. Два менеджера не должны получить два успешных конфликтующих назначения. Публичные окна не раскрывают roster сотрудников. Drag-and-drop CRM вызывает тот же reschedule command с guards; не локальный optimistic-only перенос. Разделение этапов: P09A — публичная availability в этапе 1, P09B — dispatch в этапе 2; это зависимые части одного scheduling core.

**P02-01: предложенный мобильный доступ менеджера.** Служебный Telegram callback и мобильная страница CRM обращаются к тем же candidate query и application command, что строки `/dispatch/candidates` и `/appointments` выше; callback adapter восстанавливает actor/action/request/version/idempotency из доверенного серверного mapping, а не из роли или полномочий в payload. Web использует обычную M session, I/V и CSRF. Кандидаты — не бронь; после выбора проверки актуального доступа, request/plan version, квалификации и конфликтов повторяются внутри того же транзакционного протокола. Commit фиксирует историю, audit и outbox, только затем возвращается success; stale/конфликт сообщается без повторного назначения. Deep link из уведомления содержит безопасный route без credentials/ПД, требует web login и scope check. Telegram webhook/ACK не заменяет выполнение команды. Сценарий и проект safe linking — [DECISIONS §21](DECISIONS.md#мобильное-распределение-менеджером-предложение-p02-01); endpoints и payload manager bot пока не утверждены и не реализованы.

## 8. Действия мастера и выполнение

| Метод / путь | Доступ | Назначение |
|---|---|---|
| GET `/technician/today` | T | Количество/ближайший визит/незаконченные отчёты/alerts из БД |
| GET `/technician/requests` | T | Только свои текущие назначения; history projection без PII вне окна |
| GET `/technician/schedule` | T | Собственные смены/окна/согласованные исключения |
| POST `/appointments/{id}/depart` | Назначенный T, I,V | Current tech ack+customer/разрешённое phone confirmation: visit SCHEDULED→EN_ROUTE; первичная заявка → ON_THE_WAY, WAITING_PARTS/PAUSED остаётся своей стадией; pending STOP/старая версия запрещают выезд |
| POST `/appointments/{id}/arrive` | Назначенный T, I,V | visit EN_ROUTE→ARRIVED, actual timestamp сервером; первичная заявка ON_THE_WAY→ARRIVED, return при WAITING_PARTS/PAUSED stage не меняет |
| POST `/requests/{id}/diagnostics` | Назначенный T, I,V | Findings, appointment/version reference, разрешённый start DIAGNOSTICS; direct start only on-site guard |
| POST `/requests/{id}/commands/wait-for-parts` | Назначенный T/M, I,V | reason/comment, текущий визит FINISHED с outcome WAITING_PARTS и release остатка; новый return visit отдельно |
| POST `/appointments/{id}/stop-acknowledgements` | Назначенный T; M/A documented exception, I,V | Фактическая безопасная остановка/результат/время; разрешает review pending STOP, не скрытое удаление работы |
| POST `/requests/{id}/commands/pause-for-reschedule` | M/A, I,V | После change request+STOP_ACK завершить визит/release, сохранить денежный результат → proposed PAUSED |
| POST `/requests/{id}/commands/resume-paused` | Назначенный T/M, I,V | Confirmed current on-site return visit → заранее указанная DIAGNOSTICS/WAITING_ESTIMATE_APPROVAL/IN_PROGRESS с quote guards |
| POST `/requests/{id}/commands/publish-paused-quote` | M/A, I,V | При PAUSED/WAITING_PARTS stage-preserving публикация готовой новой сметы; прежний approved due сохраняется, client decision в той же stage; после confirmed on-site return отдельный Resume |
| POST `/requests/{id}/commands/resume-parts` | Назначенный T, I,V | Confirmed on-site return visit при WAITING_PARTS → DIAGNOSTICS/IN_PROGRESS; IN_PROGRESS лишь approvedQuoteId=currentQuoteId, действующее согласие/весь состав, нет pending revision/STOP; иначе только DIAGNOSTICS→согласование без ремонта. Стадия не меняется самим выездом |
| POST `/requests/{id}/commands/start-repair` | Назначенный T, I,V | Актуальное customer quote approval + visit/version + state, отсутствие pending estimate/STOP → IN_PROGRESS |
| POST `/requests/{id}/nonstandard-items` | Назначенный T, I | kind, description, quantity; поле произвольной цены запрещено |
| POST `/nonstandard-items/{id}/decision` | M/A+pricing rights, I,V | Утвердить существующий/новый item и price version или reject, reason |
| POST `/requests/{id}/work-reports` | Назначенный T, I,V | Draft/revision со ссылкой quoteId+revision, appointmentId+planVersionId, quote lines, diagnostics/result/actual completion |
| PATCH `/work-reports/{id}/draft` | Назначенный T до close, V | Только draft; server prices readonly; состав валиден для quote/request этого отчёта |
| POST `/work-reports/{id}/submit` | Назначенный T, I,V | Валидация состава/количества, immutable revision → TECHNICIAN_COMPLETED по guards |
| POST `/work-reports/{id}/corrections` | T до close / M/A после, I,V | Новая ревизия с причиной, не overwrite accepted report; monetary delta через отдельную quote revision Q07 |
| POST `/work-reports/{id}/review` | M/A, I,V | accept/return, решение по расхождениям, не автоматическое CLOSED |

Платная работа выбирается из активного утверждённого каталога для составления сметы; отчёт ссылается на согласованные snapshot-строки, даже если текущая цена уже изменилась. Проверка `report.quoteId = line.quoteId`, совпадения request и согласованной версии обязательна; ссылки на строку другой заявки или смешение двух денежных ревизий в одном отчёте отвергаются. Если нужны исторические работы по предыдущему accepted agreement, они сохраняются отдельными связанными revisions с явным основанием, без перепривязки к новой цене. Отчёт сам не меняет amountDue. Платные строки требуют quoteId и approved строки; явно утверждённый бесплатный/NO_REPAIR результат может не иметь денежных строк/quote лишь с `noChargeBasis` и reviewer evidence, а не фиктивной нулевой ценой. Неизвестная цена не считается due=0. Stable `requestWorkItemId` связывает тот же объём между quote revisions; cumulative qty считается по lineage и только effective report revisions, не суммой всех исторических corrections. Submit атомарно FINISH визит/actual end и releases остаток reservation. Возврат на физическую доработку после FINISHED требует PAUSED→нового confirmed/acked/on-site visit; document-only correction сохраняет TECHNICIAN_COMPLETED. Monetary rework→PAUSED→PublishPausedQuote/новая approval→ResubmitReconciledReport→TECHNICIAN_COMPLETED без фиктивного ремонта только при отсутствии активного return visit: SCHEDULED сначала cancel/release, started/en-route сначала safe-stop/STOP_ACK под теми же scheduling locks. Physical rework требует Resume, не короткую reconciliation-ветку. Смешение ID строк без lineage не доказывает отсутствие двойного выполнения.

## 9. Прайс и сметы

| Метод / путь | Доступ | Назначение |
|---|---|---|
| GET `/catalog/items` | T/M/A | Фильтр kind/category/active, read-only цены для T, архивные snapshot через заказ |
| POST/PATCH `/catalog/items[/{id}]` | A или M+pricing.manage, V | Code/title/kind/duration/visibility; не текущая цена через PATCH |
| POST `/catalog/items/{id}/price-versions` | A или M+pricing.manage в city scope, I,V | NOT NULL cityId, approved fixed price/period; EXCLUDE(city,item,period), same-city source/approval/audit, без global fallback |
| GET/POST/PATCH `/catalog/{categories,brands,models,faults,service-areas}` | Read по роли, write capability | Company-wide semantic catalog; service-areas legacy alias city-scoped geography commands §12, не второй zone store. Архивирование вместо удаления используемого |
| GET/POST `/pricing/public-estimates` | M/A+pricing.manage в city scope | NOT NULL cityId, ranges/period/условия/source/disclaimer; только цены выбранного city |
| GET/POST `/pricing/rules` | M/A+pricing.manage | Company-wide stable semantic tariff definitions, без пользовательского кода/выражений |
| POST `/pricing/rules/{id}/versions` | M/A+pricing.manage в city scope, I,V | NOT NULL cityId, period/value/base/compatibility; EXCLUDE(city,rule,period), night/evening exclusive, без global fallback |
| POST `/requests/{id}/quotes/calculate` | Назначенный T/M/A в request city scope | Item IDs+quantities → серверный request city/price/rule versions и current plan timezone context (до плана intake snapshot); cross-city source rejected, нет цены→PRICE_NOT_CONFIGURED. Preview не accepted сумма |
| POST `/requests/{id}/quotes` | Назначенный T/M/A, I,V | Ревизия draft; master price override запрещён |
| PATCH `/quotes/{id}/draft` | Авторизованный staff, V | Позиции draft, каждое изменение сервером; после freeze monetary PATCH невозможен |
| POST `/quotes/{id}/submit-for-review` | T/M, I,V | Менеджеру, ещё не клиенту |
| POST `/quotes/{id}/adjustments` | M/A+pricing.adjust, I,V | Правило/значение/reason; проверить policy snapshot/limits, overlimit требует отдельного approval |
| POST `/quotes/{id}/adjustment-approvals` | A с требуемой capability, I,V | Append-only `quote_adjustment_approvals` для конкретной корректировки/ревизии/policy, explicit decision/reason; не повышение роли M |
| POST `/quotes/{id}/review` | M/A, I,V | READY/return-to-draft, reviewer обязателен |
| POST `/quotes/{id}/send` | M/A, I,V | Freeze snapshot; generic outbox в разрешённый endpoint либо разрешённая phone task; WAITING_ESTIMATE_APPROVAL по guards |
| POST `/quotes/{id}/decisions` | C через verified scoped action, I,V | `RecordQuoteDecision(quoteId,revision,APPROVE/DECLINE/QUESTION)`; один доменный handler для TG/VK/MAX |
| POST `/quotes/{id}/phone-decision` | M/A, I,V | Реальное устное решение, явное разрешение PHONE, actor/time/evidence; нельзя записать за no-call клиента |
| POST `/quotes/{id}/new-version` | T/M/A, I,V | Новая revision/review/send; сохранение предыдущего accepted agreement; новые платные работы приостанавливаются до актуального согласия |
| GET `/requests/{id}/quotes` и GET `/quotes/{id}` | По request access | Версии/header breakdown/линии/история решений, accepted agreement отдельно от pending revision |

Смета — полная накопительная детализация с уже выполненными согласованными работами, не delta invoice; новая accepted сумма заменяет прежнюю, а не складывается с ней. Quote header содержит request cityId/cityVersionId/visitTimezone, immutable price/rule source versions того же city, currency и breakdown, согласованный с БД: travel + diagnostics + works (включая явно отражённые materials) + parts + timeSurcharge + expressSurcharge + approvedSurcharges − approvedDiscounts = totalMinor; компоненты неотрицательны, каждая строка попадает в один компонент. Возвращаются также base/adjustments, применимые налоговые обозначения, rounding/calculation policy snapshots, calculationHash, immutable revision и expiry. Состав/порядок расчёта утверждаются Q06; диапазоны публичной формы не превращаются в fixed price. Замороженные monetary поля/линии/политика не редактируются; изменение создаёт ревизию. Истечение — только SENT, по которому нет принятого решения: conditional transition SENT→EXPIRED проверяет ту же версию под блокировкой. APPROVE под тем же request/quote lock проверяет `DB time < expiresAt`, если срок задан; отставший expiry worker не открывает окно позднего согласия. Истёкшая кнопка не согласовывает смету.

Предыдущее принятое соглашение сохраняет денежную силу и amountDue до принятия замены. Отправка новой ревизии блокирует **новые** платные работы, но не стирает выполненные работы, отчёт, существующий долг или receipts. Истечение/отказ новой pending revision не отменяет уже APPROVED agreement; нельзя массово поставить EXPIRED всем сметам с прошедшим expiresAt. APPROVE новой актуальной revision атомарно меняет accepted agreement и баланс по утверждённому правилу; старые callbacks отвергаются. Старая SENT revision может быть SUPERSEDED при выпуске новой, а история accepted решения сохраняется отдельно.

APPROVE не запускает мастера автоматически: `start-repair` отдельно проверяет approval и состояние. QUESTION создаёт диалог/alert и оставляет ожидание; DECLINE не означает автоматический CANCELLED и не обнуляет согласованные диагностику/выезд. Конкретный путь завершения отказа/платного diagnostic-only результата — [матрица state machine](DATABASE.md#7-state-machine-заявки), Q04/Q09. Изменение каталога не пересчитывает согласованную смету.

## 10. Учёт прямой оплаты

| Метод / путь | Доступ | Назначение |
|---|---|---|
| GET `/requests/{id}/payment-balance` | Назначенный T/M/A | amountDue, receivedNet, unpaid, overpaid, derived UNPAID/PARTIALLY_PAID/PAID, accepted agreement revision отдельно от pending quote |
| GET `/requests/{id}/payment-events` | M/A; T scoped | Неизменяемая история RECEIPT/REVERSAL/REFUND без банковских секретов |
| POST `/requests/{id}/payment-events` | Назначенный T/M/A, I,V | Только RECEIPT: positive amountMinor, currency, method, receivedAt, comment для расхождения; total из DTO не принимается |
| POST `/payment-events/{id}/reversals` | M/A+payments.correct, I,V | Сторно конкретного RECEIPT той же заявки/currency с reason; единственность/остаток и ссылка проверяются; новая receipt отдельно |
| POST `/requests/{id}/refund-events` | M/A+payments.correct, I,V | Реально выполненный возврат, originalReceiptId либо явные receipt allocations обязательны, положительная сумма в доступном остатке той же заявки/currency; не банковский перевод |

Все события append-only. Generic `CORRECTION` с неоднозначным знаком/смыслом запрещён; PATCH/DELETE payment event нет. Отмена ошибочной записи и возврат реальных денег — разные события с разными основаниями, защита от повторного расходования одной receipt обязательна. При нескольких исходных receipt возврат использует явный `allocations[{originalReceiptId,amountMinor}]` той же заявки/currency; сумма allocations равна сумме события, совокупный reversal/refund не превышает остатки. Одноисточниковый originalReceiptId — частный случай, без неоднозначного распределения сервером. Конкретные правила частичных reversal/refund и закрытия с долгом утверждаются Q08 до реализации.

Указание мастером «получено» не является банковским доказательством. Поле подписывается «сумма оплат, отмеченных в системе». Переплата сохраняется и выделяется, amountDue не подгоняется под cash received. Отмена визита/заказа, новая смета и истечение pending revision не удаляют платежи и задолженность.

## 11. Клиентские TG/VK/MAX, привязка и доставка

### 11.1. Общая модель и endpoints

**Имена сущностей согласованы с ядром P07** ([P07-CORE-CONTRACT §1](P07-CORE-CONTRACT.md#1-модель-идентичности)). Ранее документ использовал `channel_accounts` и `customer_channel_links`; они заменены, потому что реализация строится по контракту:

| Было в API | Стало | Смысл |
|---|---|---|
| `channel_accounts` (provider+subject) | `channel_endpoints` (connection+subject) | Платформенный аккаунт. Identity платформы, не право писать и не владение заявкой |
| старый `channel_endpoints` (account+connection+peer) | отдельная сущность «диалог» не нужна | Приватный peer входит в сам аккаунт; отдельная таблица дублировала бы те же три поля |
| `customer_channel_links` (customer ↔ account) | `endpoint_bindings` (endpoint ↔ `phone_identities`) | Связь аккаунта с идентичностью номера. `customers` остаётся бизнес-записью заявки, а не владельцем истории |
| — | `phone_identities`, `phone_identity_numbers` | Постоянная идентичность номера и периоды владения. Появились в P07, раньше отсутствовали |
| — | `channel_proofs` | Доказательство подтверждения номера средствами платформы |
| — | `request_channel_origins` | Происхождение заявки: provider, connection, endpoint, identity, proof, consent |

`request_channel_grants` сохраняется как request-scoped право и не заменяется происхождением: происхождение говорит, откуда пришла заявка, grant — что этому endpoint разрешено делать с ней.

Модуль CustomerMessaging/Channels содержит `channel_connections` (настроенный bot/community, provider, accessStatus/evidence/apiVersion/secrets reference), `channel_endpoints` (unique connection+subject), проверенные привязки `endpoint_bindings`, request-scoped `request_channel_grants`, versioned `request_channel_preferences`, append-only `channel_permission_events`. Регистрация/доступ к платформе, техническая возможность писать, application opt-in, legal consent и право видеть заявку — **раздельные** факты. Endpoint не создаётся из произвольного peer ID, присланного браузером или менеджером.

| Метод / путь | Доступ | Назначение |
|---|---|---|
| POST `/channels/telegram/webhook/{connectionId}` | W | TLS + configured secret header; проверенный connection, limits, inbox/dedupe; отдельная staff/client routing policy |
| POST `/channels/vk/callback/{connectionId}` | W | confirmation handshake либо secret+group_id+version validation, inbox/dedupe; provider HTTP 200 body `ok` после durable acceptance |
| POST `/channels/max/webhook/{connectionId}` | W | Проверка по актуальному официальному MAX protocol конкретного connection; unsupported schema/auth → отказ/readiness block; не принимать TG-поля по аналогии |
| POST `/telegram/webhook` | W; legacy alias | Только явно настроенный Telegram connection с теми же checks/inbox, не отдельная бизнес-логика |
| GET/POST/PATCH `/channel-connections[/{id}]` | A+channels.connections.manage; GET scoped channels.connections.read | Config/secret references/version и read-only вычисленные access/evidence summaries; **готовность/PASS/VERIFIED не записываются generic PATCH**, только команды §11.8 с evidence/capability. API не отдаёт raw secrets и не регистрирует бота автоматически |
| GET `/channel-connections/{id}/readiness` | M/A+channels.connections.read | Проверенные возможности, непроверенные prerequisites, blocked/ready и дата evidence; документированный API не равен реальному доступу бизнеса |
| GET `/requests/{id}/channel-grants` | M/A; F через public projection | Verified endpoints/grants/evidence/status без raw provider secrets; чужие customer accounts не раскрываются |
| POST `/requests/{id}/channel-grants/{grantId}/revoke` | M/A+channels.preferences.manage с evidence или C/F owner, I,V | Отозвать конкретный доступ, reason/evidence, invalidate action tokens, пересчитать next contact action |
| GET/PUT `/requests/{id}/channel-preferences` | M/A; C/F owner action, PUT I,V | primary+ordered explicitly allowed fallbacks с purpose/scope и expectedPreferenceVersion; не выводить fallback из наличия телефона |
| POST `/requests/{id}/channel-permissions` | C/F owner либо M/A evidence recorder, I,V | Application messaging opt-in/revoke; platform allow/block сюда от имени пользователя не подставляется |
| POST `/requests/{id}/phone-permissions` | F/C owner либо M/A evidence recorder, I,V | Отдельное explicit PHONE GIVEN/REVOKED, actor/purpose/version/evidence; record сам не совершает звонок |
| POST `/requests/{id}/notifications` | M/A+notifications.send, I,V | templateCode/version+whitelisted business context, target request/purpose; сервер выбирает разрешённый endpoint, не arbitrary raw payload |
| GET `/notification-templates` | M/A+notifications.read | Версионированный allowlist approved service templates, per-provider render/capabilities, legal scope |
| POST `/notification-templates/{code}/versions` | A+templates.publish, I,V | Новая reviewed версия text/action schema+allowlist+provider variants; unknown fields/scripts запрещены |
| POST `/notification-templates/{code}/versions/{version}/publish` | A+templates.publish, I,V | Активировать approved текст/allowlist, сохранить предшествующую историю deliveries; no invented business content |
| GET `/notifications/deliveries` | M/A | Статус/type/provider/request, safe codes/next attempt; без secrets/raw PII |
| POST `/notifications/deliveries/{id}/retry` | M/A+notifications.retry, I | Semantic recheck текущего grant/preference/permission/entity version, audit; не повтор доменного события |
| GET/PATCH `/alerts[/{id}]` | M/A | Attention/ack/resolution, версии и причина |
| POST `/requests/{id}/call-records` | M/A, I,V | Факт разрешённого разговора с evidence/purpose; backend отвергает no-call без explicit permission; не телефония |

`channel_permission_events` фиксирует source PLATFORM либо APP_OPT_IN, GLOBAL_ENDPOINT либо REQUEST scope с requestId для согласия этой заявки, purpose SERVICE/MARKETING и ALLOWED/DENIED/UNKNOWN с evidence/версиями; provider block/deny нормализуется в техническое DENIED. Отдельные `phone_permission_events` хранят explicit PHONE allow/revoke. `consent_records` сохраняет юридическое основание/текст независимо. Ни успешный binding, ни membership, ни открытие deep link не означают право рассылки. Сервисные сообщения соответствуют заявленной цели; маркетинг не включается молча в transactional template.

Delivery выбирает primary, а fallback только из явно разрешённого упорядоченного списка и scope. При ошибке/timeout не совершается автоматический звонок. Неопределённый исход отправки не считается недоставкой и не запускает параллельную массовую отправку в другой канал; reconciliation/ручной alert проверяет возможный дубль. Перед каждой попыткой заново проверяются connection access, grant, endpoint ownership, platform permission, application preference, permission epoch, актуальность entity/version/template и minimal PII. Отозванный доступ прекращает retry; outbox не вечный credential. При primary/routing change сохраняется unique semantic intent, увеличивается routingGeneration, прежние ещё не отправленные deliveries получают invalidatedAt (не FAILED), новые routes привязаны к generation. Старый route не уходит при действующем grant, если preference уже изменилась. Connection technical AVAILABLE отдельно от valid purpose-specific SERVICE/AUTH/INTERACTIVE capability evidence.

### 11.2. Binding: provider claim и подтверждение исходной F

[Контракт P07-03](P07-03-CONTRACT.md) уточняет application-операции для композиции T. Публичные маршруты остаются проектными до приёмки транспорта. Внутренние ISSUED/CANDIDATE соответствуют PENDING/CLAIMED. linkId — селектор, токен служит для CLAIM, pairing и версия кандидата передаются при F-confirm с CSRF и If-Match. Чужой linkId получает нейтральный 404. При D21 VK возвращает CHANNEL_NOT_READY. Первый подтверждённый origin заявки и актуальная binding образуют основание её чтения в P07-03.

Для телефонной заявки А3 отдельное одноразовое приглашение выпускает авторизованный менеджер после разговора. Private endpoint предъявляет приглашение и доказательство номера действующей контактной ревизии. Команда BindAdditionalRequestEndpoint сохраняет статус заявки и при успехе подтверждает только эту ревизию и заявку. Обе ветви отдельно проверяют правовое основание канала. Технический PLATFORM и APP_OPT_IN остаются отдельными фактами, а реальные допуски E вне тестового порта проходят свою приёмку.

Реальный protocol применяется только при фактических B–C, D с актуальным owner-decision context и нужной части E. Для MAX AS-MAX-01 принят для архитектуры и разработки core/admin/adapter/binding/contract tests без регистрации/token; реальные grant/nonce/send ждут connection/technical/live readiness и E, без нового legal evidence gate. Production/live POST channel-links для неготового scope возвращает CHANNEL_NOT_READY. Тестовые fixtures не доступны публично и не могут изменить evidence на VERIFIED. Общий интерфейс, ручной код или иной transport не создают исключение из правил. Уже созданная заявка проверяет сохранённый option/preference snapshot: поздний A-off только для новых заявок не прерывает её bind при valid B–D.

1. После consent+submit исходная F создаёт link `{provider}`. Сервер фиксирует random token hash, provider+connection+request+F scope, TTL, attempt limits, pairing challenge; raw token выдаётся один раз в deep link без ПД. Провайдер/connection нельзя заменить параметром ссылки. Старые unused tokens отзываются атомарно.
2. Клиент самостоятельно открывает бота/сообщество и выполняет предусмотренное платформой действие. Только проверенный webhook связывает token с provider account/private endpoint и записывает **CLAIM**. В ответ provider получает лишь безопасное подтверждение claim/инструкцию вернуться в исходный браузер, без номера с деталями, адреса, сметы, истории или grant. Другой получатель пересланной ссылки не становится владельцем заявки.
3. Исходная F читает link state с ограниченным identity label и pairing challenge, явно подтверждает конкретного кандидата через POST `.../{id}/confirm` с CSRF+If-Match заявки. Endpoint проверяет тот же F, актуальный claim/candidate, challenge, TTL, current request/grant state и consume once; сменившийся candidate требует нового подтверждения. Provider callback не может подтвердить F за клиента.
4. Только успешное F confirm создаёт verified customer/account evidence и request-scoped grant; M:N связь с customers проверяется, не выполняется auto-merge общей истории. Повтор не выдаёт новый доступ. Перепривязка/отзыв — отдельные команды с evidence; совпавший телефон не доказательство identity.
5. Успешные F confirm+grant, technical platform permission и application opt-in переводят WAITING_TELEGRAM_LINK (TG) / proposed WAITING_CHANNEL_LINK (VK/MAX) → MANAGER_REVIEW по утверждённой матрице; predicate `is_waiting_link` общий. До завершения всех проверок — отдельная служебная очередь, не готовность к dispatch. До platform allow запрещённый канал не используется для напоминаний; F видит next action. Если исходный браузер потерян, автоматического восстановления по bearer link нет: controlled manual recovery с проверкой/evidence и аудитом, policy Q03/Q12.
6. Дополнительный endpoint уже обрабатываемой заявки проходит тот же dual proof, но не откатывает request stage в waiting_link: только первоначальная привязка меняет этот status. Для terminal заявки — отдельно разрешённый recovery/read scope по retention; наличие customer link не выдаёт все заказы.
7. Staff invitation — отдельные token namespace/handlers и Telegram authentication proof intended employee. Клиентский token или grant не создаёт сотрудника, staff invitation не привязывает клиентскую заявку.

Таким образом, на этапе 0 предложена обязательная двухсторонняя проверка browser request ownership + verified provider claim; вариант bearer-link-only не является допустимой реализацией R2. Это проектное решение до пользовательского утверждения, а не уже работающая защита.

### 11.3. Одни действия клиента через все каналы

| Клиентское действие | Общий application read/command | Ownership, version и ответ |
|---|---|---|
| «Мои заявки» / статус | `ListClientRequests`, `GetClientRequestSummary` | Только active request grants verified endpoint; number/category/statusLabel, current visit, accepted/pending quote summary, payment summary, allowedActions; общий телефон не расширяет доступ |
| «Подтвердить визит» | `ConfirmAppointment(appointmentId,planVersionId)` | Current grant+endpoint+permission epoch+current plan; receipt конкретной версии, не смета и не automatic depart |
| «Запросить перенос» | `RequestReschedule(appointmentId,planVersionId,preference)` | Durable pending change request; manager решает, новый слот ещё не забронирован |
| «Отменить визит» | `CancelAppointment(appointmentId,planVersionId,reason)` | Будущий визит освобождается по guards; после выезда explicit pending STOP/review. Не равен отмене всего заказа |
| «Открыть смету» | `GetClientQuote` | Своя request+quote revision, snapshots, APPROVE/DECLINE/QUESTION; без internal comments/manager limits |
| «Согласен» / «Не согласен» / «Нужен вопрос» | `RecordQuoteDecision(quoteId,revision,decision)` | One-time action mapping, current grant/version/expiry; question/decline не auto CANCELLED/IN_PROGRESS |
| «Связаться с менеджером» / ответ | `SendClientMessage`, `ListClientMessages` | Только external dialogue выбранной своей заявки, delivery status; CRM internal notes исключены |
| «Изменить канал» / «Отозвать доступ» | `ChangeChannelPreference`, `RevokeRequestChannelGrant` | Explicit scope/evidence, проверенный новый endpoint; PHONE только с отдельным разрешением |
| «Подтвердить привязку» | `ConfirmRequestLink` в исходной F | Provider может только CLAIM; grant после F confirm. `AcceptStaffInvitation` — другой auth context |

Клиентские handlers входят в тот же backend и тестируются контрактно. При отсутствии callback-клавиатуры нужен поддерживаемый текстовый fallback с теми же guards, не скрытое ослабление identity checks. P07 — provider-neutral core; P07-TG/P07-VK/P07-MAX — адаптеры, для реального live/public каждый проходит отдельный access/capability gate; isolated MAX adapter по AS-MAX-01 не ждёт token. Staff Telegram Mini App отдельно. Просмотр/сообщения клиента не ограничиваются только push-уведомлениями.

### 11.4. Webhook, dedupe и ACK

| Провайдер | Transport acceptance/dedupe | Отдельный UX answer и предел подтверждения |
|---|---|---|
| Telegram | Проверить configured connection/secret header до inbox; key `(connectionId,update_id)`, сохранение+dedupe атомарно, provider 2xx после durable commit | `answerCallbackQuery` снимает ожидание; не означает domain commit или успешную оплату/подтверждение |
| VK Callback | confirmation возвращает server-specific code; обычное событие — expected secret+group_id+API version, key `(connectionId,group_id,outer event_id)` после проверки фактической версии. После durable acceptance HTTP 200 + `ok` | `messages.sendMessageEventAnswer` использует **object.event_id** нажатия, user_id+peer_id; этот event token действителен минуту. Не заменяет HTTP `ok` и не является outer event ID |
| MAX | Provider-specific discriminator/identity/dedupe key по утверждённой официальной версии. Не предполагать Telegram `update_id` или универсальный unique event ID; при отсутствии гарантированного ключа документировать составной key для типа и domain idempotency | Provider-specific callback answer, срок/метод/поддержка только после проверки официального protocol; API schema не доказывает доступ текущего бизнеса |

Без durable inbox при недоступной БД возвращается retryable provider failure, не ложный success. Worker выполняет домен+outbox атомарно и сохраняет outcome; UI callback отвечает максимально быстро допустимым provider protocol безопасным «получено/обрабатывается», если результат ещё не известен. Короткий срок UX answer не заставляет выполнить бизнес-команду до её guards; окончательный результат доставляется отдельно.

Дубли и запоздалые события ожидаемы, общего порядка провайдеров нет. Порядок не выводится из времени HTTP доставки. Ресурсный lock/optimistic versions и ожидаемые entity revisions защищают от гонок cancel/reschedule/confirm/approve. Нельзя обещать end-to-end exactly-once уведомления: outbound retry имеет отдельные transport guarantees. Raw update, peer ID, текст, action tokens/initData и секреты не выводятся в application logs; retained inbox payload минимизируется/шифруется и удаляется по policy.

Для VK: официально описаны `X-Retry-Counter` и повтор после 10 секунд, 3 минут, 10 минут, 30 минут, 1 часа; `Retry-After` с 410/429/503 и интервалом <3 часов, реальное время может быть больше. Несколько ошибок подряд временно останавливают уведомления. Это не гарантия отсутствия потерь/порядка/бесконечных retry. Внешний event_id по VKCOM callback_base — unique, повтор следует игнорировать; schema — technical evidence, фактический envelope/версия проверяются capture-тестом. `message_event.object.event_id` — другой краткоживущий идентификатор.

Для исходящего VK `messages.send` сохраняется один ненулевой int32 `random_id` на один outbox item при retry; 0 отключает uniqueness check. Методная документация в официальном поисковом индексе ограничивает дедупликацию заданным диалогом за последний час и максимум 100 последними сообщениями; полный fetch метода не удался. Поэтому собственная command/outbox идемпотентность обязательна, а random_id не обещает бессрочный exactly-once. Для других провайдеров их способ transport idempotency проверяется отдельно.

### 11.5. Официальные VK источники и уровень проверки

Проверка 19.11.2026: следующие официальные страницы получены полным текстом HTTP 200. Они подтверждают технический путь, а не доступ/модерацию конкретного сообщества:

- [Быстрый старт ботов](https://dev.vk.com/ru/api/bots/getting-started): сообщество, server/scenarios, включение бота/messages, token, client_info capabilities.
- [Сообщения сообществ](https://dev.vk.com/ru/api/community-messages/getting-started): «пользователь должен разрешить их получение»; первое сообщение приравнивается к согласию на ответные сообщения до ручного запрета; `message_allow/deny`, хранение своего списка. Здесь же `vk.me/{group_name}?ref={ref}&ref_source={ref_source}` и `vk.com/write-{group_id}?...`; параметры возвращаются в message_new, если пользователь начинает/продолжает беседу. Открытие URL само не создаёт binding/opt-in. Официальный max length ref/ref_source не найден; 255/256 не утверждаются лимитом deep link.
- [Callback API](https://dev.vk.com/ru/api/callback/getting-started): confirmation code, secret, group_id/API version, HTTP 200+`ok`, retries/Retry-After, до 10 callback servers. Confirmation code может меняться; API и UI настройки используют разные коды.
- [События](https://dev.vk.com/ru/api/community-events/json-schema): message_new, message_event, message_allow/deny; object.event_id message_event действует минуту. Для API>=5.103 message_new содержит object.message и object.client_info.
- [Проверка разрешения](https://dev.vk.com/ru/method/messages.isMessagesFromGroupAllowed): community token с messages, `(group_id,user_id) → is_allowed: 1/0`. Успешная привязка заявки не подменяет эту техническую возможность.
- [Отправка сообщений](https://dev.vk.com/ru/api/bots/development/messages): messages.send, до 20 запросов/с с community token, random_id int32. Это не отменяет квоты/ограничения конкретного метода/интеграции.
- [Клавиатура](https://dev.vk.com/ru/api/bots/development/keyboard): JSON keyboard, inline≤10 кнопок/6 рядов по 5, обычная≤40 кнопок/10 рядов по 5; payload может быть подменён, сервер обязан проверять. Поддержку определяет client_info.
- [Правила ботов](https://dev.vk.com/ru/bots-rules): администрация может отключить бота; подписка/лайки/репосты/рекламная рассылка не обязательное условие функций; отдельные ограничения рекламы/модерации. Рекламный opt-in не выводится из service permission. Не заявлена общая обязательная премодерация каждого service-бота: отдельные требования Ads API не переносятся на него автоматически.

[Метод messages.send](https://dev.vk.com/ru/method/messages.send?ref=old_portal), [callback-кнопки](https://dev.vk.com/ru/api/bots/development/keyboard/callback-keys), [sendMessageEventAnswer](https://dev.vk.com/en/method/messages.sendMessageEventAnswer), [permissions](https://dev.vk.com/reference/access-rights) найдены в официальном поисковом индексе; полный fetch этих страниц завершался timeout/network failure. [Схема VKCOM callback](https://github.com/VKCOM/vk-api-schema/blob/master/callback/objects.json) и [схема методов messages](https://github.com/VKCOM/vk-api-schema/blob/master/messages/methods.json) получены с raw GitHub, version 5.199: technical evidence форматов/unique event_id/параметров, **не policy**. В schema enum callback_type пропускает message_event при наличии его definition; не выдавать её за полную однородную гарантию всех реальных событий/версий.

[Текущие правила VK](https://dev.vk.ru/ru/rules) и [VK API terms/tariffs](https://id.vk.ru/about/business/go/legal/vkid/tariffs) требуют повторной проверки применимости. Официальный индекс правил показывает редакцию 19.08.2026 и с 07.09.2026 месячные лимиты для аккаунта business VK ID 10 000 без верификации и 100 000 000 после; полный fetch правил не удался, tariffs отдаёт только «Загружается…», отдельные aliases индекса сохраняют старую редакцию. Это evidence риска, а не подтверждённая квота ручного community token. Условия создания/проверки бизнеса, enabled intents/квоты/модерация и actual callback captures проверяются до объявления VK connection READY; регистрации/реальные API-вызовы в этапе 0 не выполнялись. Подробный реестр evidence/gates — [DECISIONS](DECISIONS.md).

### 11.6. MAX: принятое допущение и отложенное подключение

Исторические выводы по [правилам MAX](https://dev.max.ru/docs/legal/rules/), [требованиям §1.5](https://dev.max.ru/docs/legal/requirements/) и [prepare/deep links](https://dev.max.ru/docs/chatbots/bots-coding/prepare/) сохранены в [DECISIONS §14](DECISIONS.md#14-официальное-исследование-клиентских-платформ). Их текущую применимость к плану определяет прямое owner supersession [DECISIONS §20](DECISIONS.md#20-решения-владельца-r32): **AS-MAX-01 принят для архитектуры и разработки** core/admin/adapter/binding/contract tests. Самозанятость и резидентство РФ подтверждены, повторных вопросов об этих фактах или исследования договорных разрешений MAX нет.

Регистрация MAX, платформенная верификация, bot create/moderation/token отложены. До реального использования нужны эти фактические connection prerequisites, credentials, technical readiness, проверка actual platform configuration/API/protocol compatibility и успешный live staging с нужной фазой E. MAX без них не real-ready и не попадает в public list, даже при enabled draft. Это операционные условия подключения, не blocker архитектуры/P01/других модулей и не новый legal evidence demand. Generic D status/provenance сохраняется с owner-decision context; AS-MAX-01 не подменяет B/C-live/E.

Технический deep link `https://max.ru/<botName>?start=<payload>` (payload≤128 символов, bot_started) остаётся adapter detail; grant выдаёт только общий dual proof §11.2. Реальный протокол сверяется с подключённой конфигурацией на live этапе; fixtures не создают live PASS. Для Telegram официальные references: [Mini Apps validation](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app), [webhook](https://core.telegram.org/bots/api#setwebhook), [deep linking](https://core.telegram.org/bots/features#deep-linking). История их проверки и transport details — [DECISIONS §14](DECISIONS.md#14-официальное-исследование-клиентских-платформ). Текущее поручение остаётся только документационным.

### 11.7. Управление способами подтверждения

CRM раздел: **«Настройки → Клиентские каналы и способы подтверждения»**. Каноническая A–E модель [ARCH §10.4](ARCHITECTURE.md#104-настройки--клиентские-каналы-и-способы-подтверждения), поля/FK [DB §3.6](DATABASE.md#36-каталог-способов-подтверждения-ae). A=admin offer, B=actual connection, C-tech=актуальные технические checks, C-live=actual live acceptance (C=C-tech∧C-live только public/release), D=generic operational purpose/protocol compatibility с evidence/owner-decision provenance, E=customer communication rights. A не override B–E. Для MAX текущий D context учитывает принятый AS-MAX-01 и позднюю actual config compatibility без повторного юридического запроса; AS не создаёт B/C-live/E.

| Метод / путь | Capability / version | Контракт |
|---|---|---|
| GET `/settings/customer-channel-options?purpose=REQUEST_CONFIRMATION` | A/M+channels.options.read | Все3 providers, draft/published versions, A flag, B connectionConfigured/credentialsConfigured без значений, C checks/evidence/checkedAt, D purpose/protocol evidence status, effectiveOfferable, blockers[{layer,code,safeMessage}], affects=NEW_REQUESTS_ONLY; no customer PII/raw secrets |
| POST `/settings/customer-channel-options/{provider}/drafts` | A+channels.options.manage, I | Draft от опубликованной версии или пустой future option: offerEnabled, purposeBundle, label/order, connectionId nullable, reason. Токен/ready/verified/consent поля rejected; не создаёт provider account |
| PATCH `/settings/customer-channel-options/{provider}/drafts/{id}` | A+channels.options.manage, I,V(draft) | Обновить A/metadata/reference; null connection и enabled intent допустимы в draft, `publishable:false`/blockers показываются, public не меняется |
| POST `/settings/customer-channel-options/publications/validate` | A+channels.options.read | Candidate draft IDs+expectedCatalogVersion; семантически идемпотентное вычисление без side effects с read capability и **CSRF/Origin check для cookie-auth POST**. Только local B–D evidence evaluation; никаких probes/send/moderation/business-history writes, access/security log без ПД допустим |
| POST `/settings/customer-channel-options/publications` | A+channels.options.publish, I,V(catalog), expectedDraftVersions | Атомарно FINALIZE immutable option versions+new catalog/current pointer+audit/outbox invalidate. Новая/изменённая enabled option version требует actual B–D/current live PASS; disabled можно публиковать без healthy connection. Unchanged FINALIZED entries переносятся без нового enable/publish, их runtime readiness всё равно фильтруется; отказ другого неизменённого канала не мешает A-off. 409 с blockers — прежний catalog неизменен |
| GET `/settings/customer-channel-options/history` | A/M+channels.options.read | Published/draft actions, actor/time/reason/scope/new-old IDs; секреты не возвращаются |
| POST `/channel-connections/{id}/suspensions` | A+channels.connections.manage, I,V | **Отдельная** operational остановка real operations всех affected requests с reason/alerts. Не A-off, не массовый rewrite provider/consent; восстановление отдельным reviewed connection command |

`AdminOptionDTO` дополнительно различает intent `offerEnabled` и вычисленное `effectiveOfferable`: UI не рисует зелёный «работает» только по intent. Нет endpoint `PATCH {ready:true}`. Future MAX profile можно настроить заранее без B, сохранить draft `enabled` intent, но publish enabled получит CHANNEL_NOT_READY, а не фиктивную регистрацию. A-off+publication применяется к новым intake; существующие grants/binds/deliveries не отзываются этим переключателем.

**Публичный контракт** `GET /public/customer-channels?purpose=REQUEST_CONFIRMATION`:

- Ответ `{data:{catalogVersionId,evaluatedAt,purpose,items:[{optionVersionId,provider,label,displayOrder,supportedActions}]}}`; только A∧B∧C∧D. Не возвращать disabled/unready providers с availability=false/причинами; причины доступны CRM. Public IDs каталога/версии option — config references, не connection/credential IDs. `supportedActions` — закрытый публичный enum CONFIRM_VISIT/REQUEST_RESCHEDULE/CANCEL_VISIT, не raw capabilities/permission names/evidence/protocol/credential metadata; публикация unknown field rejected и contract test whitelist.
- `purpose` — allowlisted bundle, нельзя запросить более слабую capability и затем использовать её для подтверждения. Нет E до клиента; список сообщает возможность выбора, не permission писать этому человеку. Public не выдаёт токены привязки.
- `Cache-Control:no-store`. Submit повторно проверяет действующий каталог и A–D. `items:[]` означает отсутствие доступного messenger-пути. В явно включённом и принятом профиле Q24 сайт предлагает отдельное действие «Перезвоните мне». Сервер допускает `CreateCallback` (`POST /public/callback-requests`) в R только при действующем профиле, F-сессии, согласии на обработку и явном разрешении на звонок. Пустой каталог сам по себе допуск не открывает. Исторический T-контракт P05 и повторы прежних команд сохраняются.
- При new `POST /public/repair-requests` выбирается ровно один `channelSelection`; current catalog mismatch→409 CHANNEL_OPTIONS_CHANGED с инструкцией обновить список, A-off→CHANNEL_OFFER_DISABLED, B–D fail→CHANNEL_NOT_READY. Нет создания лишней заявки, silent substitute или выдачи клиентского consent. Версия выбора сохраняется в request preference, binding дополняет её grant новой revision.
- Идемпотентный replay ранее committed submit возвращает прежний результат после Auth, несмотря на последующий A-off. Уже сохранённая waiting_link заявка продолжает свой selected option snapshot при B–D; общий A-off не меняет E. Подтверждение binding/отправка проверяют actual connection/technical/live readiness, D с owner-decision context и нужную E; AS-MAX-01 не подменяет фактические B/C-live/E.
- Изменение канала существующей заявки — явный client/evidence command+new preference version; не обычная общая publication. Общий admin toggle не вызывает grant revoke/reroute/смену primary старых заявок. Connection security suspend может блокировать send старым, но сохраняет историю и создаёт attention.

Live staging acceptance — отдельный контролируемый ops/test path без public offer/A, после реальных B+C-tech+D+необходимой фазы E тестового участника и отдельного operational разрешения; C-live не предварительное условие. Не требует уже существующего live PASS, иначе возник бы цикл; результат PASS создаётся лишь фактическим успешным тестом и не public options PATCH. Никакого endpoint для произвольного `liveAccepted:true`; production не использует этот staging-only путь.

Audit обязателен на draft edits/publish/A-off/suspend: actor, reason, UTC, old/new config IDs/flags, affected scope; payload credentials/PII исключён. Concurrent publishes→412/409, один atomic current catalog. Предусмотрены N01–N12 [приёмки](ROADMAP.md#7-сценарии-административного-управления-n01n12), включая попытку bypass B–E, race GET→submit, unchanged old requests/consent и истечение readiness.

### 11.8. Требования S1 к будущим evidence-командам P07-ADM

Только проект, не реализованные endpoints. Поля/инварианты [DATABASE §3.7](DATABASE.md#37-требования-p07-adm-к-происхождению-c-tech-c-live-и-d-s1); права [DECISIONS §13](DECISIONS.md#13-текущая-модель-capability-и-операций-r2). Публикация A и запись доказательств разделены, даже если конкретному администратору позднее явно выданы оба права.

| Команда / транспорт | Capability | Обязательные проверки и результат |
|---|---|---|
| `RequestChannelReadinessChecks`, POST `/channel-connections/{id}/check-runs` | channels.readiness.run, I,V | Только allowlisted CONFIG/CREDENTIAL/WEBHOOK/TLS/ADAPTER для актуальной config/credential версии; authorized ops environment, egress/SSRF/rate guards. Создаёт run, не PASS |
| `RecordChannelReadinessCheck`, internal checker command | channels.readiness.record (service identity) | runId+kind+result+version+checkedAt/validUntil+evidenceRef обязательны; trusted scheduled checker, не browser-asserted PASS; append-only+audit, duplicate run result idempotent, stale config result не становится текущим |
| `RecordChannelCapabilityEvidence`, POST `/channel-connections/{id}/capability-evidence` | channels.evidence.attest, I,V | Purpose/protocol/platform scope, source/decision reference+checksum, reviewer/time/validity/reason и provenance обязательны. TG/VK reviewed terms+use case без выдуманной API справки; MAX учитывает принятый AS-MAX-01/DEC§20 и позднюю actual configuration/protocol compatibility, без нового legal permission demand. Assumption не маскируется как live PASS, browser override запрещён |
| `StartChannelLiveAcceptance`, POST `/channel-connections/{id}/live-acceptance-runs` | channels.live.acceptance.run, I,V | Реальные B+C-tech+D+phased E тестового участника, staging-only и отдельное разрешение реальных операций. Не требует уже существующий C-live. Создаёт controlled run, не ready flag |
| `RecordLiveAcceptance`, internal test-recorder command | channels.live.acceptance.record (trusted recorder) | runId+actual reportRef/checksum+outcome+config/protocol/capability versions+completedAt/reviewer обязательны; offline fixture не actual PASS, no browser `{liveAccepted:true}`. Append-only result/revoke, audit и readiness recompute |

CONFIG — local config/ref/schema; CREDENTIAL — provider-specific credentials validity/rights без secret в response; WEBHOOK — subscription/expected secret/probe; TLS — hostname/chain/expiry; ADAPTER — pinned version/schema/contract. Scheduler intervals/TTL/run retry policy/evidence reviewers до P07-ADM утверждаются операционным владельцем. Внешние probes/live отправки не являются побочным эффектом options.read/validate/publish. Эти команды не создаются на P01, кроме общей инфраструктуры jobs/audit и synthetic proof. DoD N03/N08/N11/N12 включает запрет direct settings/connection PATCH результата, missing evidence publish409, старую config evidence нельзя использовать для новой credential version.

### 11.9. Дельта контракта P07 (утверждено 30.11.2026)

Раздел фиксирует изменения, которые вносят контракты [ядра P07](P07-CORE-CONTRACT.md) и [подэтапа 01](P07-01-CONTRACT.md). Всё, что здесь перечислено, обязательно для реализации; остальные разделы §11 сохраняют силу.

**Новый актор `C`.** Клиент, создавший заявку из мессенджера, — отдельный вид автора, а не сотрудник. В `request_events` появляется `actor_type='C'` и колонка `actor_channel_endpoint_id`; `principal` строится как `'C:' || endpoint_id`. Платформа создавшей заявки фиксируется неизменно: в событии через цепочку endpoint → connection → provider, и в `request_channel_origins.provider`. Метка выбирается сервером, адаптер не может её подменить.

**Две ветви согласия.** `consent_records.session_id` становится nullable; добавляются `channel_endpoint_id` и `source='CHANNEL'`. Ограничение `consent_records_owner_exactly_one_check` требует ровно одного владельца: либо веб-сессия (ветвь `FORM`, поведение не меняется), либо аккаунт мессенджера (ветвь `CHANNEL`). Согласие нельзя перенести между владельцами. Уникальность доказательства — в пространстве своего владельца.

**Запрет звонка.** Новая сущность `request_call_policies` с режимами `DO_NOT_CALL` / `UNSPECIFIED`. Право на звонок по-прежнему требует действующего `GIVEN`; отсутствие запрета права не создаёт. Заявка с `DO_NOT_CALL` не попадает в метрику `callbackRequired`.

**Источник заявки.** Три метки справочника `REQUEST_SOURCE` (COMPANY scope): `CHANNEL_TG`, `CHANNEL_VK`, `CHANNEL_MAX`. Общей метки «бот» нет.

**Клиентские статусы.** Клиент видит только `ACCEPTED` / `UNDER_REVIEW` / `IN_PROGRESS` / `CLOSED` / `CANCELLED` / `UNKNOWN`. Внутреннее имя статуса клиенту не передаётся; незнакомое значение отображается как `UNKNOWN`.

**Граница первого среза.** Клиентский ответ на создание заявки и строка истории содержат **только** публичный номер и клиентский статус. Внутренний UUID заявки не передаётся до P07-04. Поля из §11.3 (`category`, `visit`, `quote`, `payment`, `allowedActions`) в первом срезе не возвращаются: они требуют доменных операций P09B/P11A и клиентской проекции P07-04.

**Срок доказательства.** Свежесть платформенного подтверждения номера — 15 минут, значение в конфиге композиции, перенос в админку каналов — P07-06.

**Правило раскрытия.** Отказ в доступе к чужой истории — всегда `404`, никогда `403`. `403` означает «аутентифицирован, но действие запрещено для собственного ресурса».

**Транспорт.** P07-01 закрывается серверной логикой без HTTP-маршрутов; клиентские endpoints появляются вместе с адаптерами P07-TG/VK/MAX. Публичные маршруты §11.1 остаются проектом до готовности соответствующего адаптера.

---

## 12. Контент, настройки, аналитика и аудит

| Метод / путь | Доступ | Назначение |
|---|---|---|
| `/content/blocks/**` | `content.read` + `manage` для записи + `publish` для публикации, пересечение scope | Реализовано: FAQ/FACT/SEO, identity/list/history/exact revision, create/publish/archive; не PATCH. CITY не даёт COMPANY-read через fallback |
| `/settings/versions[/{version}]` | SYSTEM ADMIN GLOBAL `settings.fullread`; публикация дополнительно `settings.manage` | Реализовано: полная ревизия семи полей, история и точная версия; нет manager fullread и generic JSON PATCH |
| `/settings/references/{type}/**` | Matching type read; для записи также manage | Реализовано: пять явных типов, callback требует cityId на всех маршрутах; публикация/архив не меняют историю |
| GET `/settings/readiness` | `settings.readiness.read` GLOBAL; city sections требуют независимого `geography.read` | Реализовано: safe projection без legal text/IDs, policy refs, чужого primary и фиктивного production PASS |
| `/legal/documents/**` | SYSTEM ADMIN GLOBAL `legal.read`; запись также `legal.manage` | Реализовано: identity/list/exact versions/publish только REQUEST_PROCESSING/MARKETING; нет `ADDRESS_COVERAGE` HTTP или действий с согласиями клиента |
| `/content/external-reviews[/{id}]` | Проект | **Не реализовано.** Будущее ручное ведение Avito source URL/date/excerpt/rating optional |
| `/privacy/cases` | Проект | **Не реализовано.** Будущий процесс запросов субъекта, verification/hold/исполнения по policy |
| GET `/analytics/summary` | M/A+analytics.read | funnel, closed/cancelled, average ticket, annotated payments/debt, issues |
| GET `/analytics/technicians` | M/A+analytics.read | Число ремонтов/средний чек/загрузка, период и методика |
| GET `/analytics/distribution` | M/A+analytics.read | category/cancellation/refusal/source/provider; серверные агрегаты |
| GET `/audit` | A; M+audit.read scoped | Read-only фильтры entity/actor/period, redacted fields |
| GET `/audit/self` | T+audit.self при необходимости; staff self | Только server actor=self, redacted собственные события без before/after чужих ПД; не общий audit view |
| GET `/health/live` | Internal/proxy | Процесс жив, без конфигурации/ПД |
| GET `/health/ready` | Internal/proxy | БД/совместимость схемы, не обязательный успех всех внешних провайдеров в данный момент |
| GET `/metrics` | Internal monitoring | Технические метрики без high-cardinality PII labels |

Sitemap/robots/canonical/OG/LocalBusiness — routes и SSR frontend, данные из опубликованного Content. В staging robots disallow/noindex; CRM/Mini App не индексируются. Не добавлять счётчик аналитики до legal/cookie решения; payload без телефона/адреса/неисправности.

### 12.1. Административная география и scope (P03, не P01)

Geography — подмодуль Settings одного монолита. P03-02 реализует серверную проверку GLOBAL/CITY; точная [матрица прав и контракт команд](P03-02-ACCESS.md) и [дополнения P03-05](P03-05-CONTRACT.md) имеют приоритет над историческими проектными путями/правами таблицы ниже. Код в каталоге разрешений не означает выдачу права сотруднику. Каждый route проверяет capability+GLOBAL/CITY scope, same-city refs, I/V и audit; staff raw cityId не расширяет область доступа. V1 работает с одним primary city, без пустых mock rows/фиктивных контактов. Активация второго города и UI/фильтры утверждаются позднее.

| Метод / путь | Доступ / версия | Контракт |
|---|---|---|
| GET/POST `/settings/service-cities` | GET M/A+geography.read; create A+geography.manage GLOBAL, I | Stable city code/lifecycle/currentVersion; один company context, без organization/tenant. Создание draft не активирует второй город |
| GET `/settings/service-cities/{cityId}` | M/A+geography.read в city scope | Stable city, current immutable local version, lifecycle/readiness/history refs; без secrets |
| GET/POST `/settings/service-cities/{cityId}/versions` | GET scoped geography.read; POST A+geography.manage в city scope, I,V | Immutable name/display/IANA timezone/local contacts/office hours и policy refs; не backfill snapshots и не company legal settings |
| POST `/settings/service-cities/{cityId}/versions/{versionId}/publish` | A+geography.publish в city scope, I,V | Валидные real local settings, reviewed current pointer; timezone change требует review будущих plan/replan, старые версии неизменны |
| GET/POST `/settings/service-cities/{cityId}/service-areas` | M/A+geography.read/manage в city scope; write I,V | Existing service_areas stable city-scoped IDs/code/currentVersion; archive вместо удаления используемых refs |
| GET/POST `/settings/service-cities/{cityId}/service-areas/{areaId}/versions` | M/A+geography.read/manage в city scope; write I,V | Immutable name/manual address criteria/coverage description и FULL/PARTIAL district mapping через child relation; same-city refs обязательны |
| GET/POST/PATCH `/settings/service-cities/{cityId}/administrative-districts[/{districtId}]` | M/A+geography.read/manage в city scope; write I,V | Optional реальные district records/name/code/archive; отсутствие записей допустимо, district не адресное proof |
| GET `/settings/service-cities/{cityId}/service-areas/{areaId}/versions/{versionId}/district-coverage` | M/A+geography.read в city scope | M:N FULL/PARTIAL/description только данной area version; immutable опубликованное mapping, изменение через новую area version |
| GET/POST `/technicians/{technicianId}/city-memberships` | M/A+staff.geography.read/manage в доступной city scope; POST I,V | City/validFrom/validTo/approval/history, current employment; grant/revoke берёт global tech lock, existing visits→conflict/attention+replan, не исчезают |
| GET/POST `/technicians/{technicianId}/service-area-grants` | M/A+staff.geography.read/manage в city scope; POST I,V | Existing technician_service_areas: same-city area+time-valid membership обязательны; история/approval и global tech lock |

Существующий catalog service-areas route — совместимый alias этим application commands, не отдельная географическая модель. Удаление истории/произвольная установка `ready:true` не поддерживаются. P03 создаёт structure/ports/validations; membership admin UI может завершаться P09B. P04 city prices, P05 request/F same-city, P09 schedules/assignment следуют той же модели.

### 12.2. P03-03: внутренние порты без маршрутов

**Статус:** порты реализованы и покрыты контрактными тестами; подэтап **принят владельцем 21.11.2026 в 21:34** в synthetic внутреннем scope после адресной доработки трёх замечаний независимого ревью; принятый срез коммитится отдельным локальным коммитом, SHA не заявлен. Контракт — [P03-03-CONTRACT](P03-03-CONTRACT.md). Сам P03-03 **не добавлял HTTP-маршрутов**. Внутренние порты вызываются доверенным серверным кодом в уже открытой транзакции, сами не аутентифицируют и не проверяют capability. Защищённые staff routes появились отдельно в P03-05 (§12.3); external reviews/privacy cases не реализованы.

- **Настройки компании:** новая опубликованная ревизия только внутренней типизированной командой с ожидаемой последней версией; неизвестные/пустые поля отклоняются, поэтому неполная конфигурация не публикуется. Значения — ссылки на reviewed политику и реквизиты оператора, не сами политики; реальные значения задаёт владелец позже.
- **Справочники:** `CALLBACK_INTERVAL` строго в городе, остальные малые справочники — в компании; версия выдаётся с точным типом/областью/меткой/источником, архивирование не меняет прошлый снимок.
- **Контент:** публикация — новая неизменяемая ревизия и смена указателя; fallback компании только при явном разрешении блока, с provenance. Контакты/часы/timezone не копируются.
- **Документы и согласия:** документ company-wide; версия хранит неизменяемый текст/body, checksum и основание. Synthetic-тесты используют собственный текст; реальные тексты утверждает владелец. Согласие — append-only событие `GIVEN`/`REVOKED` с целью, основанием и точной версией текста. Устаревшая версия и раздельные цели проверяются сервером. `ADDRESS_COVERAGE` — зарезервированное слово словаря целей без live-включения: реального документа, seed и маршрута нет, synthetic-вставка допустима только для проверки раздельности целей до решения по Q02.
- **Anchor до submit:** минимальная доверенная серверная сессия (хеш секрета, город и его версия, срок из вызывающей политики, однократный отзыв). TTL по умолчанию не задаётся — Q02 открыт; привязка к заявке и публичный выпуск сессии — P05.
- **Readiness** этого среза перечисляет конкретные отсутствующие поля и актуальные документы по целям; это не приём заявок и не production readiness.

### 12.3. P03-05: реализованный staff HTTP, synthetic scope

[Контракт P03-05](P03-05-CONTRACT.md) и общий `@fixlevelup/p03-contracts` задают точную матрицу routes/DTO/capabilities. Только staff web на одном HTTPS origin, exact Origin + session CSRF для записи, `no-store`, scope/тип/видимость проверяет сервер. Правки без сохраняемого черновика — в памяти редактора до явной публикации неизменяемой ревизии; прежние geography draft commands сохраняются. Версии города с признаком публикации не обязательно являются текущими.

- Десять management mutations: UUID `Idempotency-Key`, для существующих агрегатов — сильный `If-Match: "p03-vN"` с положительным N. Geography сохраняет `geo-vN`, включая **staff** `geo-v0` для первой команды с новым сотрудником; это не P03 receipt version. Авторизация реальной запрошенной и исходной исторической цели и типа предшествует 409 о несовпадении. Для bootstrap revoke исключение: после authority запрошенного кода любое несовпадение digest возвращает фиксированный 404. Exact replay возвращает минимальную идентичную receipt при текущем праве; после последнего ожидания проверяются свежие DB-часы. При потерянном COMMIT ACK — один авторизованный read-only lookup, без автоматического повтора мутации.
- Только точные method/path увеличивают 4 KiB auth/обычный strict JSON лимит: legal POST publish до 1 MiB, content POST publish до 128 KiB, geography coverage PUT до 64 KiB. Фактические UTF-8 bytes и абсолютный 10 s deadline до DB, сжатие запрещено. Ошибки уровня приложения — безопасный problem envelope, без body/SQL; некорректный Content-Length может получить нативный пустой 400 от Node до приложения, без echo и эффекта в БД. Не все транспортные отказы — JSON.
- Пагинация с keyset применяется после scope/type/parent фильтра; lists ≤512 KiB UTF-8, истории — summaries без полных тел и provenance; exact content ≤256 KiB, exact legal ≤2 MiB. Отдельный GET exact revision повторно авторизует parent/type/scope. Full coverage GET — целиком или отказ, независимо от paged district picker.
- Нет public/F/intake, клиентских consent actions, новых файловых HTTP, P04/P09/providers; external reviews/privacy cases выше остаются проектными. E927/927, browser150/150 и реальный HTTPS smoke1/1 подтверждены; окончательный Astra Gate 2 — PASS, открытых MUST нет. Владелец принял P03-05 в synthetic scope 22.11.2026; отдельный полный аудит Astra P03-01…P03-05 — PASS; актуальный E933/933 и новый HTTPS smoke1/1 пройдены, [общий аудит](P03-AUDIT.md); [итоговые доказательства](P03-05-CONTRACT.md#4-итоговые-доказательства-22112026).

### Методика аналитики (предложение)

Фильтр явно указывает basis: creation cohort для funnel, closed_at для завершений/среднего согласованного чека, received_at для суммы отмеченных оплат. Показывать unpaid amount отдельно от числа неоплаченных; cancelled orders с debt не исключать молча. Мастер по ремонту/визиту и распределение денег при смене мастера требуют Q14. Клиентские черновики/непривязанные обращения — отдельная группа, без искусственного повышения conversion. В каждой DTO — selected cityId/cityVersionId/period/timezone/basis/asOf/definitionsVersion. Timezone выбранного city задаёт границы локального периода; общий multi-city period/aggregation contract вводится явно перед вторым городом, без browser/global timezone default. Dashboard/technician summary и аналитика используют согласованные definitions, но не выдают operational live counts за неизменяемый финансовый отчёт.

## 13. Контрактные тесты и готовность API

На этапе реализации OpenAPI содержит securitySchemes, обязательность I/V headers, DTO request/response каждой роли, enum статусов, validation bounds, safe errors и версию схемы. Единый Vitest5.1.1 runner для backend/frontend/common, Supertest HTTP и Playwright browsers следуют [ARCH §3](ARCHITECTURE.md#3-предлагаемый-стек) и exact inventory [Preflight B](P01-PREFLIGHT.md#b-исторический-exact-baseline-r32-и-действующий-контракт-версий); Oxc legacy decorators/partial metadata требуют Nest integration/build proof и независимого `tsc --noEmit`, совместимость ещё не доказана. Typed client генерируется из schema; CRM/Mini App/public UI не копируют произвольные интерфейсы вручную. CI проверяет compatibility и breaking changes. Добавочные provider поля/routes сначала появляются в схеме; legacy aliases вызывают те же commands и guards, deprecated status/enum mapping утверждается отдельно. Нельзя незаметно менять семантику уже развёрнутого клиента под тем же `/api/v1`.

Обязательны негативные проверки каждой protected группы: unauthenticated; другая роль; чужой request/file/quote/account/endpoint UUID; inactive user; stale session/version/permission epoch; невозможный state; лишнее price/status/provider identity поле. Для I — same body, changed body, parallel repeat, timeout после commit и повтор после отзыва доступа. Для PII — T history/public projection redaction, no-store и отсутствие request bodies в proxy/app telemetry.

Обязательная release/evidence matrix включает **все69** сценариев (25 исходных+20 M+12 X+12 N) [дорожной карты](ROADMAP.md). Ниже технические assertions внутри этих сценариев, не замена/перенумерация IDs:

- G01–G07 — вложенные geography assertions существующих X02/X05/X06/X08 и N/DoD, без новых top-level IDs: callback/request/visit same-city NOT NULL; rename/rezone сохраняет snapshots; cross-city price rejected/accepted quote stable; city+zone membership guards; plan timezone/global tech UTC conflict; v1 без city selector; второй synthetic city с иной timezone/районами/ценами существующими командами без ALTER фундаментальной схемы. P01 проверяет только synthetic FK/snapshot proof, не создаёт domain tables.
- Одинаковая команда с тем же результатом/ошибкой через TG/VK/MAX и REST staff; никакой цены/перехода внутри adapter.
- Forwarded link даёт только CLAIM без ПД/grant; wrong/missing/expired F, CSRF, changed candidate/challenge, reused token и несовпадающий provider/connection не подтверждают binding; ETag заявки возвращается F read. Общий телефон/provider account не раскрывает заказы другого customer; manual recovery/staff invitation используют отдельные evidence/auth paths.
- Platform allow/block, application opt-in, legal consent, preference и request grant изменяются независимо; revoked epoch блокирует старые actions/outbox, PHONE fallback/phone decision/call-record запрещены без explicit phone permission. Timeout не запускает автоматический звонок/параллельную рассылку.
- Wrong provider secret/group/connection/schema, duplicate/reordered events, недоступная БД и внешний провайдер после commit; VK outer event_id и button object.event_id не смешиваются; callback UX answer отдельно от durable domain result. MAX key не подменяется Telegram update_id.
- Два менеджера назначают конфликтующее время; reschedule/address/schedule-exception идут под общими locks. Fail новой брони сохраняет старую; successful new version сбрасывает обе confirmations; старая кнопка/retry/outbox не подтверждает новый план. После started новый визит связан predecessor и не стирает actuals.
- Future customer cancellation освобождает бронь без automatic order CANCELLED; после выезда DTO остаётся pending STOP до review/technician acknowledgement. Долг и выполненная работа сохраняются; клиентский reschedule preference не создаёт бронь сам.
- Состязание quote approve/expiry/new-version; SENT→EXPIRED не затрагивает уже accepted agreement; новая pending revision не обнуляет amountDue, но блокирует новые платные работы. Cross-request/cross-revision report line и overlimit adjustment без конкретного approval отвергаются.
- RECEIPT/reversal/refund immutable, проверяются original receipt/request/currency/остаток и повтор; generic CORRECTION отвергается. Dashboard counters/filter links согласованы по asOf/definitionsVersion; technician summary не раскрывает старую PII.

Операции, зависящие от открытых вопросов соответствующего модуля, остаются проектом; принятое AS-MAX-01/owner §20 не открывает заново MAX legal discussion. Registration/credentials/technical/live/E gates действуют только при реальном подключении и не блокируют architecture/P01/core/adapter/другие модули. P07 core отделён от адаптеров; P09A availability предшествует P08A engineering формы, P08B — отдельный live/release scope с >=1 опубликованным готовым messenger, MAX зависимость условна только при его публикации; P09B dispatch — в ориентировочной группе этап2; P11A quote API может разрабатываться параллельно P10/P11B UI только после стабильного контракта/необходимых доменных prerequisites. Реализация начинается после явного разрешения зависимого подэтапа; окончательные схемы endpoints утверждаются вместе с ER/state machine и юридическими основаниями.
