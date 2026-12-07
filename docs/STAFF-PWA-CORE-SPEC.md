# STAFF-PWA-CORE — базовый контур единого PWA сотрудников, клиентского ярлыка «Сервисная книжка» и подтверждения звонком (`D115–D119`)

**Редакция 1.6 · 06.12.2026 (статус актуализирован `07.12.2026`: документация принята владельцем `06.12.2026`; реализация и миграция `045` приняты владельцем в изолированном контуре 07.12.2026 и находятся в рабочем дереве; прошла все раунды кодового zero-trust и adversarial-аудита с итоговым `VERDICT: PASS`; финальная сверка: исправлена колонка `r.role_type = 'SYSTEM'` в триггере `045` под `foundation.roles` и опциональные поля `StaffWebPrincipal` под `typecheck` и `staff-authz-http.test.ts`).** Учтены решения владельца `D115–D119` ([`DECISIONS`](DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026), [план разворота](PRODUCT-PIVOT-2026-12.md)), модель доступа [`RBAC.md`](RBAC.md) и спецификация очереди `А1.2` [`P07-03-SPEC.md`](P07-03-SPEC.md).

[Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

[Инженерный контракт STAFF-PWA-CORE](STAFF-PWA-CORE-CONTRACT.md) · [План разворота 06.12.2026](PRODUCT-PIVOT-2026-12.md) · [RBAC](RBAC.md) · [P07-03-SPEC](P07-03-SPEC.md) · [P07-ADM-UI-SPEC](P07-ADM-UI-SPEC.md)

---

## 1. Цель и строгие границы этапа

`STAFF-PWA-CORE` (шаг 3 дорожной карты разворота) закладывает единый, локализованный в РФ (`152-ФЗ`) фундамент мобильного рабочего места сотрудников поверх `apps/web` (расширение `P02`), а также клиентский PWA-фундамент «Сервисной книжки» и бесплатного подтверждения номера звонком менеджеру (`0 ₽`, расширение `P08A` поверх `P07-03b`). Этап снимает зависимость рабочего контура сотрудников от Telegram (`P09B-MTG` и `P10` TG заморожены по `D115`).

### 1.1. Что входит в `STAFF-PWA-CORE`

1. **Расширение `web-auth` на роль `TECHNICIAN` и профиль сессии `STAFF_PWA` (`D119`):**
   - поддержка роли `TECHNICIAN` в `WebRole` (`'ADMIN' | 'MANAGER' | 'TECHNICIAN'`) и нового канала сессии `STAFF_PWA` в `foundation.web_sessions` (миграция `045`);
   - первый вход сотрудника на устройстве по логину и паролю, выданным системным администратором, с последующей **постоянной скользящей сессией** без повторного ввода пароля и **мгновенным серверным отзывом** при блокировке, смене пароля, смене роли, инкременте `auth_version` или точечном отзыве устройства;
   - закрытие пробела `RBAC.md` по первичной выдаче и сбросу веб-учётных данных (`POST /api/v1/staff/:id/web-credentials`, только `SYSTEM ADMIN`, Argon2id, аудит, без возврата/логирования секретов в логах);
   - жёсткая серверная RBAC-изоляция: `TECHNICIAN` гарантированно получает `403` на любых маршрутах `/crm/*` и доменных портах `P03`/`P04`/`P05`/`P07-ADM`/`P07-STORE`.
2. **Единая PWA-оболочка `apps/web` и локализация в РФ (`D115`, `D119`):**
   - `manifest.webmanifest` для рабочего PWA сотрудников (`/staff/*`, `/crm/*`) и отдельный `client/manifest.webmanifest` для необязательного клиентского PWA «Сервисная книжка» (`/client/*`);
   - локальный Service Worker (`/sw.js`) с жёсткой политикой безопасности кэша (запрет кэширования `/api/*`, ответов с ПДн и защищённых файлов; кэширование только версионированной статики `/_next/static/*`, локальных иконок и `/offline`);
   - каркас мобильных разделов `/staff/login`, `/staff/master`, `/staff/manager`, `/staff/manager/preliminary`, `/staff/profile/notifications` и унифицированный контракт локального хранилища офлайн-черновиков (`IndexedDB` с обязательной очисткой при `logout`/`401`/смене `staffId`, наполняется формами отчётов в `P10-PWA`);
   - автоматическая проверка `152-ФЗ`: ноль внешних зарубежных шрифтов, CDN и трекеров в `apps/web`, плюс подтверждённый дефолт `TELEGRAM_AUTH_ENABLED=0`.
3. **Уведомления сотрудникам: `Web Push` (VAPID) без ПДн + опциональный дубль в MAX (и резерв под ВК в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4), `D119`):**
   - таблицы `foundation.staff_push_subscriptions`, `foundation.staff_channel_alert_link_tokens`, `foundation.staff_channel_alert_links`, `foundation.staff_notification_deliveries` и `foundation.staff_notification_throttle_buckets` (миграция `045`);
   - строгий zero-PII инвариант: в `Web Push` payload и в дубле мессенджера никогда не передаются ФИО, телефон, адрес, код домофона или свободный текст заявки — только тип события, обезличенный идентификатор/номер и относительная ссылка внутрь авторизованного PWA;
   - доставка через `OutboxWorker` (`STAFF_NOTIFICATION_DISPATCH`, до `OUTBOX_MAX_ATTEMPTS = 3` попыток) с авто-деактивацией мёртвых push-подписок (`404`/`410`) и независимой деградацией опционального дубля;
   - в рамках `STAFF-PWA-CORE` живой приём кода привязки (через `AlertChannelBindingPort` в `t-main.ts`) и дублирование (через `AdapterRegistryPort` в `t-worker.ts` / `WorkerModule`) работают для уже присутствующего в `T`-композиции адаптера **`MAX`** (`apps/api/src/channels/max/`), тогда как провайдер **`VK`** поддержан на уровне схемы БД и API-контракта и честно отдаёт `503 NOT_READY` до подключения в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4) (`047`).
4. **Клиентский PWA-ярлык «Сервисная книжка», голосовой код `А1.2` (`0 ₽`) и каркас ссылки талона (`D116–D118`):**
   - необязательный баннер «Сохранить Сервисную книжку на экран» (`beforeinstallprompt` + подсказка для iOS Safari), **никогда** не навязываемый на первом входе на сайт;
   - публичный HTTP-мост `POST /api/v1/public/preliminary-intakes` и `GET /api/v1/public/preliminary-intakes/:id/status` в `RequestIntakeController` поверх уже реализованного в `P07-03b` метода `RequestIntake.createPreliminary` (`apps/api/src/requests/intake/service.ts:671`) + клиентский экран `/client/verify-phone` (короткий код формата `[A-HJ-NP-Z][0-9]{3}`, кнопка звонка `tel:+7...`, таймер TTL) и мобильный экран менеджера `/staff/manager/preliminary` (поверх существующих маршрутов `/api/v1/crm/preliminary-intakes*`);
   - защищённый каркас `/client/warranty/[token]` (`Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow, noarchive`), честно отдающий `503 NOT_READY` до выпуска реальных гарантийных талонов в `P13`.

### 1.2. Что строго НЕ входит в `STAFF-PWA-CORE`

- Реализация активного дублирования `VK_MIRROR` в ВКонтакте (подключается поверх уже готовых таблиц и портов `STAFF-PWA-CORE` в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4), миграция `047`).
- Бизнес-экраны расписания, подбора кандидатов и назначения мастеров (`P09A`, `P09B`, `P09B-MPWA`).
- Бизнес-экраны выполнения заказа мастером (`ack`/`depart`/`arrive`/сметы/предвизитная наценка/фотоотчёт — `P10-PWA`, `P11A/B`, `P12`).
- Выпуск электронных гарантийных талонов и реферальная программа (`P04-EXT`, `P13`).
- Платные SMS-шлюзы, Flash Call, а также разморозка Telegram (`P07-TG`, `P09B-MTG`, `P10-TG` остаются `FROZEN / A-off`).
- Изменение исторических миграций `001–044` или ослабление release-барьера композиции `R` (T-only поддеревья `requests/` и `channels/` остаются вне сборки `R`).

---

## 2. Профиль сессии `STAFF_PWA`, выдача паролей и RBAC-изоляция (`D119`)

### 2.1. Два независимых профиля веб-сессии

Существующий контур административной веб-сессии `CRM` сохраняется без ослабления политик для браузерной работы на ПК; рядом вводится профиль `STAFF_PWA` для привязанных мобильных устройств сотрудников:

| Параметр | Профиль `CRM` (существующий) | Профиль `STAFF_PWA` (новый) |
|---|---|---|
| Допустимые роли | `ADMIN`, `MANAGER` | `TECHNICIAN`, `MANAGER`, `ADMIN` (при явном входе из PWA) |
| Idle TTL (скользящий) | `30 мин` (без изменений) | `30 суток` (`P30D`, сдвигается на `now + 30d` при активности и `/auth/session/renew`) |
| Absolute TTL | `12 часов` (фиксированный, без изменений) | `365 суток` (`P365D`; при явной ротации `POST /auth/session/renew` сдвигается до `now + 365d` с соблюдением `created_at < idle_expires_at <= absolute_expires_at`, обеспечивая постоянную работу без релогина на активном устройстве) |
| Cookie `__Host-fixlevelup_session` | Session cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) | Persistent cookie (`Max-Age=2592000` на 30 суток, обновляется при скользящем продлении/ротации; те же `HttpOnly; Secure; SameSite=Strict; Path=/`) |
| Метаданные устройства | Не хранятся | Обезличенный `device_label` (до 80 симв.) + `last_seen_at` для списка активных устройств |
| Мгновенный отзыв | `revoked_at`, `auth_version`, деактивация, смена пароля/роли | Идентично + точечный отзыв отдельного устройства сотрудником (`self`) или массовый отзыв всех сессий сотрудника администратором |

> [!IMPORTANT]
> Профиль `STAFF_PWA` **не** вводит отдельный долгоживущий refresh token в `localStorage` или `IndexedDB` — сессия остаётся строго серверной, привязанной к `HttpOnly` cookie `__Host-fixlevelup_session`, CSRF-токену (`HMAC-SHA256`) и проверке `auth_version` + `employment_state = 'ACTIVE'` в каждом запросе. Это исключает кражу токена через XSS и гарантирует мгновенный отзыв при утере телефона.

### 2.2. Первичная выдача и сброс учётных данных сотрудника

В базовом `P02` создание сотрудника (`POST /api/v1/staff`) регистрировало карточку `foundation.staff`, но не создавало запись в `foundation.staff_web_credentials` (у `fixlevelup_runtime` не было `INSERT`-гранта). Для запуска рабочего PWA мастеров и менеджеров добавляется защищённый административный поток:

1. Только `SYSTEM ADMIN` (право `staff.credentials.manage` в `GLOBAL` scope) вызывает `POST /api/v1/staff/:id/web-credentials` (с `If-Match: "staff-v<version>"`, где `version = auth_version + profile_version`) для активного сотрудника (`TECHNICIAN` или `MANAGER`; для самого себя и другого `ADMIN` смена идёт через `/auth/password/change` или CLI `staff:recover`).
2. Администратор задаёт `login` (только при первичной выдаче; при сбросе логин неизменен) и временный пароль (соответствующий политике `isValidPassword`), либо сервер генерирует криптостойкий одноразовый пароль и возвращает его **ровно один раз** в теле ответа с заголовком `Cache-Control: no-store`.
3. Сервер хэширует пароль `Argon2id`, записывает `must_change_password` (`true` по умолчанию при выдаче/сбросе — сотрудник обязан задать собственный пароль после первого входа через `POST /api/v1/auth/password/change`, либо `false` по явному флагу администратора), инкрементирует `staff.auth_version` (мгновенно разрывая старые сессии и обновляя `ETag`) и пишет неизменяемый аудит в `foundation.audit_logs` (строго без пароля).
4. Пока `must_change_password = true`, гейт в `AuthorizationService.lockedPrincipal()`, `AuthorizationService.policy()` / `StaffWebAuthGuard` и `POST /api/v1/auth/session/renew` блокирует **все** доменные и CRM-маршруты (`403 PASSWORD_CHANGE_REQUIRED` через `ProblemFilter` и `IntakeProblemFilter`), оставляя доступными только `/auth/me`, `/auth/password/change`, `/auth/logout` и `/access`.
5. Открытая самостоятельная регистрация сотрудников остаётся полностью запрещена.

### 2.3. Жёсткая изоляция `TECHNICIAN` от CRM

- На сервере: `AuthorizationService.lockedPrincipal()` разрешает `STAFF_PWA` для `TECHNICIAN` (отклоняя `channel = 'CRM'`), но **ни один** доменный шлюз CRM (`withP03`, `withP04`, `withP05`, `withChannelAdmin`, `withCloudWitness`, `/api/v1/staff` управление, `/api/v1/roles`) не принимает роль `TECHNICIAN` — ответ строго `403 FORBIDDEN`.
- `GET /api/v1/access` для `TECHNICIAN` возвращает `role: 'TECHNICIAN'`, `surface: 'STAFF_MASTER'`, без CRM-полей (`p03Permissions`, `p04Permissions`, `p05Permissions`, `channelPermissions`, `cloudWitnessPermissions` не возвращаются) и с набором собственных прав (`staff.self.read`, `staff.self.update`, `staff.self.deactivate`, `staff.self.push.manage`, `staff.self.alertchannels.manage`).
- В `apps/web`: переход `TECHNICIAN` на `/crm/*` немедленно перенаправляет на `/staff/master` (при этом UI-редирект носит вспомогательный характер — авторитетной границей всегда остаётся сервер).

---

## 3. Уведомления сотрудникам: `Web Push` (VAPID) + опциональный дубль в MAX/ВК (`D119`)

### 3.1. Архитектура доставки и правило «0 ПДн в уведомлении»

```mermaid
flowchart LR
  Domain["Доменное событие (P09B / P10 / P11 / P13 / P07-03b)"] --> Outbox["foundation.outbox_events\n(STAFF_NOTIFICATION_DISPATCH)"]
  Outbox --> Worker["OutboxWorker\n(StaffNotificationHandler)"]
  Worker --> Guard["Zero-PII Payload Guard\n(allowlist полей + запрет ПДн)"]
  Guard --> WebPush["Web Push (VAPID)\nвсе активные подписки сотрудника"]
  Guard --> Mirror["Опциональный дубль MAX (и ВК в P07-VK-ACTIVE)\n(если включён в профиле сотрудника)"]
  WebPush --> PWA["Service Worker /sw.js\n→ клик открывает /staff/... внутри PWA"]
  Mirror --> Chat["Личный чат MAX / ВК\n→ кнопка открывает /staff/..."]
```

1. **Строгий запрет ПДн (`152-ФЗ`):** push-сервисы браузеров (Google FCM, Apple APNs, Mozilla Autopush, Huawei/RuStore) и внешние мессенджеры **не должны получать ПДн клиента**. В payload `Web Push` и в тексте дубля допускаются только:
   - `eventType` из закрытого справочника (`NEW_ASSIGNMENT`, `ASSIGNMENT_REASSIGNED`, `VISIT_CONFIRMED`, `QUOTE_DECISION`, `PRELIMINARY_CALL_QUEUE`, `REFERRAL_PAYOUT_TASK`, `SYSTEM_TEST`);
   - обезличенный `entityRef` (публичный короткий номер заявки или UUID без имени/телефона/адреса);
   - относительный `targetPath` внутри `apps/web` (например, `/staff/master`, `/staff/manager/preliminary`);
   - метка времени `issuedAt`.
2. **Устойчивость и чистота подписок:**
   - при получении HTTP `404` или `410` от push-провайдера подписка немедленно помечается `state = 'REVOKED'` (`revoked_reason = 'ENDPOINT_GONE'`), чтобы не засорять очередь;
   - при отзыве `web_session`, смене `auth_version` или деактивации сотрудника все связанные `staff_push_subscriptions` автоматически исключаются из рассылки (проверяется в SQL на момент доставки);
   - сотрудник может отправить тестовое уведомление себе (`POST /api/v1/staff/push-subscriptions/:id/test`), чтобы на привязанном телефоне сразу проверить разрешения ОС и доставку.
3. **Опциональный дубль в личный MAX (и ВК в Срезе 2 [`P07-VK-ACTIVE`](P07-VK-CONTRACT.md#85-интеграция-vk-дубля-уведомлений-сотрудников-vk_mirror-staff-pwa-core-4)):**
   - сотрудник в `/staff/profile/notifications` нажимает «Привязать MAX» (либо «Привязать ВК» после подключения `P07-VK-ACTIVE`) → сервер выдаёт короткий одноразовый код привязки `FLS-XXXX-XXXX` (TTL 10 мин, хранится хэш SHA-256);
   - сотрудник отправляет код в официальный бот MAX компании (а в `P07-VK-ACTIVE` — в сообщество ВК) → адаптер фиксирует `staff_channel_alert_links` (в отдельной от клиентских `phone_identities` таблице);
   - до подключения Среза 2 `P07-VK-ACTIVE` запрос `POST /api/v1/staff/alert-channels/VK/link-tokens` честно возвращает `503 NOT_READY` (в UI кнопка ВК помечена «Доступно после подключения канала ВК»);
   - привязка мессенджера **никогда не даёт прав входа** в CRM/PWA и служит исключительно резервным дублём срочных уведомлений (с тем же правилом «0 ПДн клиента»); отключение или сбой дубля не блокирует доставку `Web Push`.

---

## 4. Клиентская «Сервисная книжка», голосовой код `А1.2` и защищённая ссылка талона (`D116–D118`)

### 4.1. Необязательное клиентское PWA «Сервисная книжка» (`D116`)

- **Без навязывания на входе:** главная страница и быстрая форма заявки работают как мгновенный мобильный сайт без всплывающих окон «Установите приложение».
- **Отдельный манифест `/client/manifest.webmanifest`:** `name: "FixLevelUp — Сервисная книжка"`, `short_name: "Сервисная книжка"`, `start_url: "/client"`, `scope: "/client"` (включает стартовый адрес без завершающего слеша), `display: "standalone"`.
- **Точка предложения:** компактная карточка «Сохранить на экран телефона» появляется только на экране после успешного создания заявки (включая экран голосового кода `/client/verify-phone`), в личном кабинете `/client` и на экране гарантийного талона `/client/warranty/[token]`. На Android/Chrome использует перехваченный `beforeinstallprompt`, на iOS Safari показывает 2-шаговую визуальную подсказку («Поделиться» → «На экран „Домой“»).

### 4.2. Бесплатное подтверждение номера звонком менеджеру (`А1.2`, `0 ₽`, `D117`)

Поверх уже принятой миграции `035` (`P07-03b`) и доменного сервиса `RequestIntake.createPreliminary` ([`apps/api/src/requests/intake/service.ts:671`](../apps/api/src/requests/intake/service.ts#L671)) замыкается сквозной веб-поток без платных SMS/Flash-call:

1. Клиент без ВК и MAX заполняет черновик заявки (строго без имени и номера телефона в теле черновика — инвариант `D69` / `rejectContactFields`!) и выбирает подтверждение «Позвонить менеджеру (бесплатно)».
2. Фронтенд вызывает `POST /api/v1/public/preliminary-intakes` (с активной `FProof`-сессией `__Host-fixlevelup_f_<uuid>`, заголовками `X-Form-Session-Id`, `X-CSRF-Token`, `Idempotency-Key` и подтверждённым `consent: { evidenceId, documentVersionId }`).
3. Экран `/client/verify-phone` отображает:
   - крупный короткий проверочный код формата `[A-HJ-NP-Z][0-9]{3}` (например, `A123`) и таймер его действия (при идемпотентном повторе клиент сохраняет ранее показанный код в памяти вкладки);
   - кнопку `tel:+7...` (`serviceNumber` в E.164) и инструкцию «Позвоните с номера, который указываете для связи, и назовите код менеджеру»;
   - ненавязчивый блок установки ярлыка «Сервисная книжка».
4. Менеджер в мобильном PWA `/staff/manager/preliminary` (и в `/crm/preliminary`) вводит продиктованный код → `POST /api/v1/crm/preliminary-intakes/matches` раскрывает черновик с аудитом раскрытия → менеджер сверяет АОН входящего звонка, заносит имя и подтверждённый телефон клиента и нажимает «Подтвердить заявку» → `POST /api/v1/crm/preliminary-intakes/:id/redeem` атомарно гасит код и создаёт подтверждённую заявку `P05`.

### 4.3. Каркас защищённой ссылки гарантийного талона (`D117`, `D120`)

- Маршрут `/client/warranty/[token]` закладывается на этапе `STAFF-PWA-CORE` с жёсткими заголовками приватности (`Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow, noarchive`) и строгой клиентской/серверной валидацией формата токена (непрогнозируемый 256-битный `base64url`).
- До реализации выпуска гарантийных талонов в `P13` endpoint `GET /api/v1/public/warranty-cards/:token` честно возвращает `503 NOT_READY` (единый стандарт с `P07-VK-CONTRACT`), а UI показывает информативный экран без утечки данных. При раскрытии в `P13` талон будет отображать только номер заказа, перечень работ, полоску срока гарантии и кнопки *«Обратиться по гарантии»* / *«Новый ремонт»* — **никогда** полный адрес или телефон клиента.

---

## 5. Локализация в РФ (`152-ФЗ`) и заморозка Telegram (`D115`)

1. **Строгий запрет зарубежных ресурсов в `apps/web`:**
   - все шрифты — системный стек (`system-ui`) или локальные файлы в `apps/web/public/fonts/`;
   - все иконки PWA (`192x192`, `512x512`, `maskable`, `apple-touch-icon`) — локальные файлы в `apps/web/public/icons/`;
   - автоматический тест проверяет исходники и собранный вывод `apps/web` на отсутствие `fonts.googleapis.com`, `fonts.gstatic.com`, `googletagmanager.com`, `google-analytics.com`, `cdn.jsdelivr.net`, `unpkg.com`, `telegram.org`.
2. **Заморозка Telegram (`D115`):**
   - `TELEGRAM_AUTH_ENABLED` по умолчанию равен `'0'` (выключен);
   - при `TELEGRAM_AUTH_ENABLED=0` (по умолчанию) в `AppModule.register` не монтируются все 5 Telegram-контроллеров (`TelegramAuthController` для `POST /api/v1/auth/telegram-miniapp`, `TelegramStaffController`, `TelegramRolesController`, `TelegramPermissionsController`, `TechnicianTerritoryController`);
   - сборочный тест явно подтверждает `404` на `POST /api/v1/auth/telegram-miniapp` при `TELEGRAM_AUTH_ENABLED=0`, при сохранении таблиц `staff_telegram_links` и кода `P02-05` без удаления.

---

## 6. Срезы реализации и приёмка

Этап разбивается на 4 последовательных верифицируемых среза:

| Срез | Содержание | Композиция |
|---|---|---|
| **`SPC-1`** | Миграция `045` (с `READ COMMITTED` + `pg_advisory_xact_lock`/`LOCK TABLE` по `042`/`043`, очисткой push-подписок в `cleanup_web_sessions()`), расширение `WebRole`/`web_sessions` (`STAFF_PWA`), `AuthorizationService` + `StaffWebAuthGuard` + `IntakeProblemFilter` (`mustChangePassword` и `p03-grants.ts`), `role-policy.ts` + `workspace.ts`, выдача `web-credentials` и отзыв сессий (`StaffController`), строгая RBAC-изоляция `TECHNICIAN`, профильные пины `authReady()` и `measureCatalogManagement()` (`P07_044_CATALOG_PIN` → новый `P07_CATALOG_PIN`) | `R` + `T` |
| **`SPC-2`** | `Web Push` (VAPID) подписки и R-безопасный `StaffAlertChannelsController` (зарегистрированы в `AppModule` до `StaffController`, с опциональным `AlertChannelBindingPort`), `assertZeroPiiPushPayload`, `WorkerModule` с массивом `notificationPorts` (`STAFF_NOTIFICATION_DISPATCH` активен и при `STAFF_WEB_PUSH_ENABLED=0` для дубля `MAX`, `OUTBOX_MAX_ATTEMPTS = 3`), T-only мост `alert-channels-bridge/*` и `bootstrap/t-worker.ts` (`MAX` в `T`, `VK` — `503 NOT_READY` до `P07-VK-ACTIVE`) | `R` (Web Push + controller) + `T` (MAX bridge + `t-worker.ts`) |
| **`SPC-3`** | `apps/web` PWA-оболочка (`manifest.webmanifest`, `client/manifest.webmanifest`, `/sw.js`, локальные иконки, `/offline`), каркас `/staff/*`, `IndexedDB` контракт черновиков, аудит `152-ФЗ`, сохранение `apps/web/tests/production.test.ts` | `apps/web` |
| **`SPC-4`** | Публичный маршрут `POST /api/v1/public/preliminary-intakes` и `GET .../status` в `RequestIntakeController`, клиентский экран `/client/verify-phone`, мобильная очередь `/staff/manager/preliminary`, каркас `/client/warranty/[token]` и сквозные тесты | `T` (API) + `apps/web` |

### Матрица приёмки

| Проверка | Наблюдаемый результат |
|---|---|
| `STAFF_PWA` и постоянная сессия (`D119`) | `TECHNICIAN` и `MANAGER` входят через `POST /api/v1/auth/login` с `channel: 'STAFF_PWA'`, получают `HttpOnly` cookie с `Max-Age=2592000`; `POST /auth/session/renew` сдвигает `idle` и `absolute`, сохраняя `session.id`; сессия **мгновенно** перестаёт работать (`401`) при деактивации, смене пароля, инкременте `auth_version` или отзыве устройства |
| Выдача учётных данных и `mustChangePassword` | `SYSTEM ADMIN` создаёт/сбрасывает учётные данные сотрудника через `POST /api/v1/staff/:id/web-credentials` (`If-Match: "staff-v<version>"`, `Cache-Control: no-store`, аудит без пароля); `MANAGER`/`TECHNICIAN` получают `403`; пока `must_change_password = true`, любые доменные маршруты возвращают `403 PASSWORD_CHANGE_REQUIRED` |
| Изоляция `TECHNICIAN` | Сессия `TECHNICIAN` получает `403` на всех маршрутах `/api/v1/crm/*`, `P03`, `P04`, `P05`, `P07-ADM`, `P07-STORE`, `/api/v1/staff` (кроме `/staff/self*`, `/staff/push-subscriptions*`, `/staff/alert-channels*`); `GET /api/v1/staff/push-subscriptions` не перехватывается `StaffController.@Get(':id')` |
| `Web Push` без ПДн (`152-ФЗ`) | Подписка/отписка/тест работают; попытка передать телефон, адрес или произвольный текст в payload отвергается fail-closed; `404`/`410` деактивирует подписку; отзыв сессии прекращает доставку |
| Дубль в MAX (и резерв ВК) | Привязка MAX по одноразовому коду `FLS-XXXX-XXXX` изолирована от клиентских `phone_identities`, не выдаёт прав входа, отправляет уведомление без ПДн клиента; отказ дубля не ломает `Web Push`; запрос привязки `VK` до `P07-VK-ACTIVE` честно отдаёт `503 NOT_READY` |
| PWA и Service Worker | Оба манифеста валидны; `/sw.js` не кэширует `/api/*`, `/crm/*`, `/staff/*` и защищённые файлы; `logout`/`401` очищает локальное хранилище черновиков; клиентский баннер установки не показывается на стартовом экране; `apps/web/tests/production.test.ts` зелёный |
| Голосовой код `А1.2` (`D117`) | Клиент с `FProof` создаёт preliminary без ПДн (`D69`) через `POST /api/v1/public/preliminary-intakes` и видит код `[A-HJ-NP-Z][0-9]{3}` на `/client/verify-phone`; менеджер на `/staff/manager/preliminary` раскрывает и погашает код в подтверждённую заявку `P05` |
| `152-ФЗ` и заморозка TG (`D115`) | В сборке `apps/web` нет зарубежных CDN/шрифтов/трекеров; при `TELEGRAM_AUTH_ENABLED=0` маршрут `POST /api/v1/auth/telegram-miniapp` возвращает `404`; release-барьер `p05-release-composition.test.ts` зелёный |
| Миграция `045` и профили БД | Чистая установка `001..045`, upgrade `044 → 045`, `pg_dump --format=custom` → `pg_restore`, `cleanup_web_sessions()` без `23503` при наличии `staff_push_subscriptions`, поколоночные гранты `fixlevelup_runtime` (`has_table_privilege = false` на новых таблицах), профильные пины `legacy-readiness.ts` (`authReady()` и `measureCatalogManagement()` `P07_044_CATALOG_PIN` + новый `P07_CATALOG_PIN`), `p07-store-t-entry.test.ts` и `inventory-check.mjs` проходят без `skip` |

### Команды верификации

```powershell
corepack pnpm run build
corepack pnpm run db:test-migrations
corepack pnpm run db:test-constraints
node infra/p0305-browser-smoke/inventory-check.mjs
$env:FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS='1'; $env:FIXLEVELUP_SYNTHETIC_ORCHESTRATOR='1'; corepack pnpm exec vitest run apps/api/tests/staff-pwa-*.test.ts apps/api/tests/web-auth*.test.ts apps/api/tests/p03-authorization-unit.test.ts apps/api/tests/p05-role-bridge.test.ts apps/api/tests/rbac-authz.test.ts apps/api/tests/p07-06-authz.test.ts apps/api/tests/p05-release-composition.test.ts apps/api/tests/p07-profile-db.test.ts apps/api/tests/p07-upgrade-db.test.ts apps/api/tests/p07-06-migrations-db.test.ts apps/api/tests/p07-044-migrations-db.test.ts apps/api/tests/p07-store-migrations-db.test.ts apps/api/tests/p07-store-upgrade-db.test.ts apps/api/tests/p07-store-t-entry.test.ts apps/api/tests/p07-adapter-permissions-db.test.ts apps/web/tests/staff-pwa-*.test.ts apps/web/tests/staff-pwa-*.test.tsx apps/web/tests/access-client.test.ts apps/web/tests/p07-06-authz.test.ts apps/web/tests/production.test.ts
```

Результат засчитывается строго при `--skipped 0` и зелёном `corepack pnpm run build`.
