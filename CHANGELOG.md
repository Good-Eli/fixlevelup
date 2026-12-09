# История изменений

## 09.12.2026 — `P07` закрыт по MAX: живые приёмки `MAX` и `VK` пройдены на staging

- **Живые прогоны `C-live` выполнены на реальном VPS-стенде** (`fixlevelup.ru`, композиция `T`, PostgreSQL, Caddy, реальные платформенные API). Оба канала получили `PASS` с пятисценарной матрицей:
  - **`MAX`**: `MAX-L1..L5 = PASS`, `MAX-L6 = NOT_READY` (граница `P09B`/`P11A`), прогон `13a7e445-b36b-4c5a-88d2-2eada953d2c2`, приёмка действительна до **09.03.2027**; канал опубликован в каталоге (`provider: MAX`, `displayOrder: 10`).
  - **`VK`**: `VK-L1..L5 = PASS`, прогон `c26c7db2-204f-4c90-8bff-85a9990b7ed5`, `participant_ref 21822027`, приёмка действительна до **09.03.2027**; прямая отправка `outcome=SENT` с совпавшим `externalMessageId` на повторе.
- **Готовность обоих каналов:** `B`, `C-tech`, `D`, `C-live` — все `PASS`, `ready: true`.
- **Три дефекта шторки MAX, найденных живым прогоном и исправленных** (`docs/P07-MAX-LIVE-CONTRACT.md` §3.4): кнопка `open_app` не доносит `payload` → переход на диплинк `https://max.ru/<bot>?startapp=<payload>`; `authDate` от клиента приходит в миллисекундах → `parseMaxMiniAppTimestamp` принимает обе длины; ключ HMAC контакта — **токен бота напрямую**, а не производный `HMAC("WebAppData", token)`.
- **Четвёртый дефект — вход в шторку не из нашей кнопки** (§3.5): у бота MAX есть собственная кнопка запуска, она открывает `/max/app` без `?startapp=`. Добавлен `POST /api/v1/channels/max/miniapp/context`: подключение определяется перебором настроенных ботов по подписи `initData`, клиентские значения не принимаются. Ловушка: маршрут обязан быть в `MAX_ROUTE_FAMILY_POLICIES` с `rawBody: true`, иначе `400 BAD_REQUEST`.
- **VK Mini App `app_id 54943836`.** Реализованы `apps/miniapp/src/vk-bridge.ts` (`VKWebAppGetPhoneNumber`, `VKWebAppGetClientVersion`) и диагностический экран `/vk/diag` (он же `/vk/app` — адрес из настроек приложения). Показывает только имена полей и длины, без номера и подписи.
- **Два дефекта VK-моста, найденных на живых клиентах и исправленных.** Первый: ответ нативных клиентов приходит DOM-событием `VKWebAppEvent` (`event.detail`), а не `message` — подписка только на `message` давала таймаут после подтверждения номера на телефоне. Второй: запрос уходил «веером» во все каналы, и на нативном клиенте `parent.postMessage` срабатывал всегда (`window.parent === window`), уводя запрос в никуда; теперь отправка строго через канал своего транспорта.
- **Факты `VK-L5` по трём клиентам:** `desktop_web` и `m.vk.ru` возвращают `isValid`, нативный Android — **ни одного** булева признака (только `phone_number` и `sign`). Документация VK для `VKWebAppGetPhoneNumber` поля `is_verified` не содержит вовсе; `VKWebAppValidatePhone` отсутствует в списке поддерживаемых методов моста. Отсюда основание верификации — `SERVER_API_REQUIRED`. Негативный тест «аккаунт без подтверждённого телефона» признан **недостижимым** (аккаунт VK создаётся по номеру и подтверждается SMS) и записан как `UNREACHABLE`, а не выдан за проверенный. `iOS` не измерен — устройства нет.
- **Инфраструктура доказательств.** `prepare-c-live.mjs` расширен VK-веткой (`vkL1..vkL5` из фактов, а не из ручной записи); `probe-vk-format.mjs` подтвердил, что VK принимает `format_data` в plain JSON и отвергает base64. Найдены и обойдены ловушки: отчёт приёмки по умолчанию писался в несмонтированный `/var/lib/fixlevelup/live-reports` (потеря артефакта) и `fieldShapes` с длинами отвергался scrubber как `REPORT_CONTAINS_FORBIDDEN_KEY`.
- **Наблюдаемость:** `startup_failed` в раннере глотал причину; добавлен ограниченный вывод под `FIXLEVELUP_DEBUG_STARTUP=1`.
- **Границы.** `VK` намеренно **не опубликован**: канал остаётся в режиме `D105` (номер не подтверждается, клиента ведём на сайт), поэтому `P07-VK-ACTIVE` (Срез 2, миграция `047`, `VK_MINIAPP_CONTACT`) не начат. `P07-TG` остаётся `FROZEN / D115`.

## 07.12.2026 — принята реализация `P07-MAX` (Срез 1, в `T`, `AS-MAX-01`)

- Владелец принял реализацию Среза 1 `P07-MAX` после 3-раундового кодового и контрактного аудита (`PASS: 0 CRITICAL, 0 HIGH, 0 MEDIUM, 0 LOW`, `254/254` тестов в 19 файлах, `55` тестов `P07-MAX`, CI-порог `1497`, `R`-изоляция `src/channels` подтверждена). Изменения находятся в рабочем дереве без коммита. [Аудит и приёмка](docs/SUBTASKS-EVIDENCE.md#acceptance-p07-max) · [журнал аудита §20](docs/P07-CHANNELS-AUDIT.md#20-трёхраундовый-аудит-реализации-кода-p07-max-срез-1-07122026--pass-0-critical-0-high-0-medium-0-low).

## 07.12.2026 — приняты `P07-VK` (Срез 1), код раннеров `P07-MAX-LIVE` и `P07-ADM-UI` в композиции `T`

- **Приёмка реализации (`07.12.2026`).** По итогам многораундового кодового аудита (`PASS: 0 BLOCKER, 0 HIGH, 0 MEDIUM, 0 LOW` по всем трём срезам, [`docs/P07-CHANNELS-AUDIT.md` §21](docs/P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), [`docs/SUBTASKS-EVIDENCE.md`](docs/SUBTASKS-EVIDENCE.md#acceptance-p07-vk-max-live-adm-ui)) **владелец принял в изолированной композиции `T`**:
  - **`P07-ADM-UI`** — вкладка CRM «Настройки → Клиентские каналы», T-монтирование `ChannelAdminModule` + `RouteFamilyPolicy` (`bodyLimit: 32_768`), удержание `TG` в `A-off` (`D115`) и отключение 5 Telegram-контроллеров при `TELEGRAM_AUTH_ENABLED=0` (`31` тест: `11` API + `20` Web);
  - **`P07-VK` (Срез 1: `D105` + `04c` `/vk/files`)** — `apps/api/src/channels/vk/*` (Callback API `5.199`, 10с лизинг в `channel_inbox` `044`, D106 scrub, Living Card с `format_data` UTF-16 и `Anchor-Down Reissue`, `verifyVkLaunchParams`, 5-маршрутный `VkMiniAppFilesController`, `VkBotApiClient` с `createVkReadinessProbe`) + `/vk/files` в `apps/miniapp` (`27` тестов `p07-vk-*` + `14` `apps/miniapp`);
  - **`P07-MAX-LIVE` (код раннеров и портов в композиции `T`)** — `apps/api/src/channels/live/*` (`SCHEDULED_CHECKER` / `checker-cli.ts` с динамическим `vkProbe` и проверкой всех 5 маршрутов `miniapp/files/*`, `RECORDER` / `live-acceptance-runner.ts` с `vkCrossChannelPolicyVerdict`, fail-closed `MAX-L1` в `LIVE`, резолвингом `endpointId` и `FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE`, `report-store.ts` со scrubber-проверкой телефонов `152-ФЗ`, `tls-trust.ts`, `secret-provider.ts`, `legal-documents-seed.ts`), `production-templates.ts` / `synthetic-templates.ts`, `T`-only `bootstrap/t-worker.ts` (`34` теста `p07-max-live-*`).
- **Проверки и CI:** `16/16` тестовых наборов (`199/199` тестов, `0 skipped`) на реальной изолированной PostgreSQL (`FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS=1`), `eslint --max-warnings 0`, `typecheck` (`api` `tsconfig.build.json`/`tsconfig.t.json`, `web`, `miniapp`), сборки `api` (`build-release.mjs`, барьер `R`), `web` (`Next.js`) и `miniapp` (`Vite`) — `PASS`; порог `p07-verify` в `.github/workflows/ci.yml:387-389` обновлён до **`1497`**.
- **Границы и статус коммита:** приёмка относится к изолированной композиции `T`; живые staging-прогоны `P07-MAX-LIVE` (`VK-L1..L5 / Q22`, `MAX-L1..L6 / Q21`), код Среза 2 `P07-VK-ACTIVE` (миграция `047`), `P07-MINIAPP-UI` и cutover в `R` не выполнялись; рабочая БД не мигрировалась, реальных ПД нет. Локальный коммит по [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md) не создавался, поскольку общие отслеживаемые файлы рабочего дерева содержат совмещённые изменения параллельно принятых в рабочем дереве срезов (`P07-MAX` Срез 1, `STAFF-PWA-CORE` `045`, `P04-EXT` `046`).

## 07.12.2026 — приняты реализации `STAFF-PWA-CORE` и `P04-EXT`

- Владелец принял оба этапа после исправлений и повторной проверки в изолированной среде. [Аудит и приёмка](docs/SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

## 07.12.2026 — принята документация `P07-VK-ACTIVE` (`047`, ред. `1.13`)

- **Аудит и приёмка документации `P07-VK-ACTIVE`.** По итогам 4-раундового кодового и междокументного zero-trust аудита (`PASS: 0 CRITICAL, 0 HIGH, 0 MEDIUM, 0 LOW`, [`docs/P07-CHANNELS-AUDIT.md`](docs/P07-CHANNELS-AUDIT.md#19-четырёхраундовый-аудит-готовности-документации-к-старту-кода-p07-vk-active-round-1922-07122026--pass-0-critical-0-high-0-medium-0-low)) **владелец принял документацию `P07-VK-ACTIVE` `07.12.2026`**: [`docs/P07-VK-SPEC.md`](docs/P07-VK-SPEC.md) и [`docs/P07-VK-CONTRACT.md`](docs/P07-VK-CONTRACT.md) (ред. `1.13`), а также [`docs/P07-ADAPTER-CONTRACT.md`](docs/P07-ADAPTER-CONTRACT.md) (ред. `0.12`). Смежные контракты и статусные сводки синхронизированы с фактическим рабочим деревом (миграции `045`/`046`, Срез 1 `P07-VK`/`P07-MAX`, `P07-ADM-UI`, раннеры `P07-MAX-LIVE`, CI-базлайн `1476` в `.github/workflows/ci.yml:387-389`). Это приёмка документации — код Среза 2 `P07-VK-ACTIVE` (миграция `047`) и отдельного UI-среза `P07-MINIAPP-UI` не начат.

## 06.12.2026 — приняты `P07-STORE` и `P07-ADAPTER-CORE`; поворот на российские каналы (`D115–D123`)

- **Приёмка ядра `P07`.** Владелец принял реализацию `P07-STORE` (миграция `043`) и `P07-ADAPTER-CORE` (миграция `044`) — прогресс `P07` — **16 из 16** срезов ядра (`100%`). Код закоммичен `6034f05`; регрессии по итогам аудита — отдельным коммитом ([план P07](docs/P07-PLAN.md), [спецификация](docs/P07-STORE-SPEC.md), [контракт](docs/P07-STORE-CONTRACT.md), [аудит](docs/P07-STORE-AUDIT.md), [контракт адаптеров](docs/P07-ADAPTER-CONTRACT.md)).
- **Регрессии аудита в этом коммите:** удержание `FOR UPDATE SKIP LOCKED` в функциях очистки `044` (параллельные уборщики больше не блокируют друг друга), индексы `channel_inbox_retention_delete_idx` и `channel_ui_actions_expiry_idx`, обратные связи `channel_perm_events` ↔ `channel_endpoint_permissions`, доступность вместо отказа в `ledger-verification` (mid-proof сбой зависимости остаётся `LEDGER_UNAVAILABLE`), серверный маршрут `POST /api/v1/channels/<provider>/miniapp/files/bootstrap` (`apps/api/src/channels/shared/files-sheet.ts`), правки `estimate-preview`/`intake-wizard`/`living-card-runner`, обновлённые наборы `p07-*` и пин CI (`1348` утверждений).
- **Поворот 06.12.2026 (`D115–D123`).** Зафиксированы решения владельца: Telegram (`P07-TG`, `P09B-MTG`, `P10`) → `FROZEN / A-off`; целевые каналы — сайт + необязательное PWA «Сервисная книжка», ВК (группа + VK Mini App), MAX (шторка/мини-приложение), телефон с голосовым кодом `0 ₽`; единое PWA сотрудников (`STAFF_PWA`); гарантийные талоны `6–12 мес`; предвизитная наценка мастера с авто-округлением; свободно складывающиеся показательные скидки; двухрежимная реферальная программа. Сводная спецификация — [`docs/PRODUCT-PIVOT-2026-12.md`](docs/PRODUCT-PIVOT-2026-12.md), решения — [`docs/DECISIONS.md`](docs/DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026).
- **Приёмка документации `STAFF-PWA-CORE` и `P04-EXT` (`06.12.2026`).** После многораундовых zero-trust и adversarial-аудитов (`VERDICT: PASS`, `0 P0 / 0 P1 / 0 P2`) владелец принял документацию реализации [`STAFF-PWA-CORE-SPEC.md`](docs/STAFF-PWA-CORE-SPEC.md) / [`STAFF-PWA-CORE-CONTRACT.md`](docs/STAFF-PWA-CORE-CONTRACT.md) (ред. `1.6`, миграция `045`) и [`P04-EXT-SPEC.md`](docs/P04-EXT-SPEC.md) / [`P04-EXT-CONTRACT.md`](docs/P04-EXT-CONTRACT.md) (ред. `1.4`, миграция `046`). Это приёмка документации — код и миграции `045`/`046` не начаты.

## 05.12.2026 — реализация P07-STORE (`043`) и P07-ADAPTER-CORE (`044`) подготовлена в `T`

- **Что сделано.** Написана реализация двух принятых документов: `P07-STORE` — миграция `043` (`20261207000100_p07_cloud_event_witness`), модули `apps/api/src/infrastructure/cloud-witness`, вкладка CRM «Настройки → Облачный журнал безопасности» и release-барьер, исключающий этот контур из композиции `R`; `P07-ADAPTER-CORE` — миграция `044` (`20261208000100_p07_channel_adapter_runtime`), `apps/api/src/channels/shared`, публичная страница `/channels` и шторки `apps/miniapp` на `/tg/files`, `/max/files`, `/max/request` при сохранении стенда P01 на `/`.
- **Текущее состояние каналов и приёмка документации (`06.12.2026`):** `P07-TG` заморожен решением `D115`; реализация Среза 1 `P07-MAX` (`apps/api/src/channels/max/`, 6 тестовых файлов) подготовлена в рабочем дереве без коммита и ожидает приёмки/изоляции; **владелец принял документацию [`P07-ADM-UI-SPEC.md`](docs/P07-ADM-UI-SPEC.md) (ред. `1.5`), [`P07-VK-SPEC.md`](docs/P07-VK-SPEC.md) / [`P07-VK-CONTRACT.md`](docs/P07-VK-CONTRACT.md) (ред. `1.11`) и [`P07-MAX-LIVE-SPEC.md`](docs/P07-MAX-LIVE-SPEC.md) / [`P07-MAX-LIVE-CONTRACT.md`](docs/P07-MAX-LIVE-CONTRACT.md) (ред. `1.10`) 06.12.2026** после повторного кодового аудита готовности `PASS` ([`docs/P07-CHANNELS-AUDIT.md`](docs/P07-CHANNELS-AUDIT.md#18-повторный-кодовый-аудит-готовности-после-правок-p07-max-round-18-06122026--pass-0-blocker-0-major-0-minor)); это приёмка документации — код и live-прогоны не начаты.
- **Коммиты.** `6034f05` — код (157 файлов), `41c70bf` — статусы в документации. Проверки на этом дереве: `pnpm typecheck`, `pnpm lint`, весь набор `p07-` — `1325 passed | 2 skipped (1327)`; два пропуска — Linux-lab (`pg_dump`/`pg_restore`), в CI-лаборатории они выполняются.
- **Исправлено после первого прогона CI.** `1953374` — регрессия в `p07-restore-db.test.ts`: тест публикует вторую редакцию согласия, а сид аккаунтов вставлял `GIVEN` против прежней версии, и триггер `23514` останавливал прогон; теперь версия читается из `current_version_id` после публикации. Там же убраны три литерала в `p07-adapter-client-surfaces.test.ts`, которые Gitleaks читал как `generic-api-key` (base64-подобный action token и два использования `claim-secret-1234567890`); для уже опубликованного blob `6034f05` добавлены три history-only исключения с SHA-256 blob, одобренные владельцем 05.12.2026, по образцу исключений синтетических UUID от 03.12.2026.
- **Зависимости.** `897e858` — `minimatch` поднят до `11.0.10` через override из-за `GHSA-3924-r96c-gp9w` (low, транзитивная dev-зависимость eslint). Патч-версия уже выпущена и входит в диапазон eslint, поэтому гейт `infra/ci/dependencies.mjs` снова проходит без ослабления проверки и без allowlist.

## 04.12.2026 — принята документация P07-STORE, P07-ADAPTER-CORE, P07-TG, P07-VK, P07-MAX и P07-MAX-LIVE

- **Приёмка документов.** Владелец принял документацию шести наборов: `P07-STORE` ([спецификация](docs/P07-STORE-SPEC.md), [контракт](docs/P07-STORE-CONTRACT.md), [аудит](docs/P07-STORE-AUDIT.md) ред. 1.4), общий слой адаптеров `P07-ADAPTER-CORE` ([контракт адаптеров](docs/P07-ADAPTER-CONTRACT.md) ред. 0.11), а также спецификации и контракты реализации [P07-TG](docs/P07-TG-CONTRACT.md), [P07-VK](docs/P07-VK-CONTRACT.md), [P07-MAX](docs/P07-MAX-CONTRACT.md) и [P07-MAX-LIVE](docs/P07-MAX-LIVE-CONTRACT.md) ред. 1.4 ([журнал аудита каналов](docs/P07-CHANNELS-AUDIT.md)).
- **Основание.** Решения владельца `D100–D114` от 04.12.2026 ([DECISIONS](docs/DECISIONS.md)): границы `P07-STORE` как внеплощадочного дублирования критических событий, два S3-профиля Яндекс Облака, единый дизайн-стандарт «Спокойный премиум-сервис», `Anchor-Down Reissue`, трёхкарточный конструктор заявки `А2` с ориентиром цены, выделение `P07-ADAPTER-CORE` с миграцией `044`, посадочная страница `/channels` и шторка `apps/miniapp`. Аудиты: `P07-STORE` — `PASS (0 P0, 0 P1, 0 P2)` после 13 раундов; каналы — `PASS (0 P0, 0 P1, 0 P2)` после 14 раундов.
- **Границы приёмки.** Это приёмка документов, а не кода. Код `P07-STORE` (миграция `043`), `P07-ADAPTER-CORE` (`044`), адаптеров TG/VK/MAX и live-приёмки не начат. Порядок старта: `P07-STORE` → `P07-ADAPTER-CORE` → независимые `P07-VK` / `P07-MAX` / `P07-TG` → `P07-MAX-LIVE`; после `P07-ADAPTER-CORE` адаптеры независимы друг от друга. Пререквизит старта `P07-STORE` — локальные коммиты принятых `04`/`05`/`06` по [COMMIT-PROTOCOL](docs/COMMIT-PROTOCOL.md).
- **Не вошло в коммит.** Реализация `P07-04`/`05`/`06` (миграции `036`–`042`, модули `apps/api/src/{channels,contact-tasks,files/client-files,history,notifications}`, клиентские экраны и связанные тесты) остаётся незакоммиченной: её приёмка состоялась отдельно 04.12.2026, а разделение коммитов по срезам требует отдельного прохода по общим файлам дерева.



## 04.12.2026 — P07-06 (06a, 06b, 06c) принят владельцем

- **Приёмка P07-06.** Владелец принял выполнение срезов **P07-06a**, **P07-06b** и **P07-06c** 04.12.2026 в изолированной композиции `T` ([журнал аудита](docs/P07-06-AUDIT.md), [контракт](docs/P07-06-CONTRACT.md), [спецификация](docs/P07-06-SPEC.md)). Прогресс `P07` — **15 из 16** срезов (`94%`, остался `P07-STORE`).
- **Объём P07-06 (`040`–`042`):** миграции `20261206000100_p07_channel_admin_catalog` (`040`), `20261206000200_p07_channel_evidence` (`041`) и `20261206000300_p07_channel_admin_acl` (`042`), административный контур `P07-ADM` (версии конфигурации подключений, каталог/публикация, maintenance с паузой outbox `'DEFER'`, аварийная остановка, evidence/отзывы, настройки каналов, рабочий `RequestOffers` и `GET /public/customer-channels`, RBAC UI), доработки CRM (`06b`: источник в реестре `p07-v1`, происхождение/запрет звонка в карточке, `callAllowed` в дашборде, очередь А1.2 и А3) и клиентские представления + очередь `05b`/переписка/недоставка/настройки Е4 (`06c`) на синтетическом транспорте `T`.
- **Границы приёмки и статус коммита:** Только композиция `T` (синтетический транспорт, `P07-STORE` и клиентские адаптеры TG/VK/MAX не подключены, live-приёмка не выполнялась, release `R` маршруты P05/P06/P07 не регистрирует, рабочая БД не мигрировалась, реальных ПД нет). Локальные коммиты для `04`, `05` и `06` ещё не создавались и ожидают отдельного указания владельца по [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md).

## 04.12.2026 — P07-05 (05a, 05b) принят владельцем

- **Приёмка P07-05.** Владелец принял выполнение срезов **P07-05a** и **P07-05b** 04.12.2026 в изолированной композиции `T` после 3 раундов независимого/внешнего zero-trust аудита (`PASS: 0 MUST, 0 SHOULD, 0 NIT`) и закрытия оставшихся косметических замечаний NIT ([журнал аудита](docs/P07-05-AUDIT.md#16-приёмка-реализации-p07-05-05a--05b--04122026), [evidence](docs/SUBTASKS-EVIDENCE.md)). Прогресс `P07` — **12 из 16** срезов (`75%`).
- **Объём P07-05 (`038`–`039`):** миграции `20261205000100_p07_notifications` (`038`) и `20261205000200_p07_messages_callback` (`039`), доставка владельцу (`REQUEST_ACCEPTED`/`STATUS_CHANGED`), сверка `UNKNOWN` (`P07_NOTIFICATION_RECONCILE`), резерв D78/D79/D98, вопрос номера D80 (`number-prompts`), переписка `CLIENT`/`INTERNAL` (D87/D97), письменные обращения и обратный звонок D81–D86/D95 (`contact-tasks`), групповые копии D42/D96, уведомления об удалении D94 и проекция недоставки для CRM.
- **Границы приёмки и статус коммита:** Только композиция `T` (синтетические транспорт и шаблоны, клиентские адаптеры не подключены, release `R` маршруты P07 не регистрирует, рабочая БД не мигрировалась, реальных ПД нет). Локальный коммит по [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md) не создавался из-за общих отслеживаемых файлов с непринятым `06a–06c` (`040`–`042`).

## 04.12.2026 — P07-04 (04a, 04b, 04c) принят владельцем

- **Приёмка P07-04.** Владелец принял выполнение срезов **P07-04a**, **P07-04b** и **P07-04c** 04.12.2026 в изолированной композиции `T` после 3 раундов независимого zero-trust аудита кода (`PASS: 0 P0, 0 P1, 0 P2`) и закрытия трёх косметических P3-наблюдений ([журнал аудита](docs/P07-04-AUDIT.md#10-приёмка-реализации-p07-04-04a--04b--04c--04122026), [evidence](docs/SUBTASKS-EVIDENCE.md)). Прогресс `P07` — **10 из 16** срезов (`63%`).
- **Объём P07-04 (`036`–`037`):** миграции `20261204000100_p07_history_groups` (`036`) и `20261204000200_p07_client_files` (`037`), групповая история/приглашения/настройки видимости и трёхслойный `RevocationRuntimeGate`/`LocalDurableRevocationJournal` (`04a`), карточка клиента с `requestHandle` (`CLIENT_HANDLE_AEAD`), правилом `DETAILS` (`Q04-17`) и командами (`04b`), C-ветвь файлов и открепление F-файлов с проверкой обоих согласий и DDL `CHECK ((state = 'DELETED') = (deleted_at IS NOT NULL))` (`04c`), двойной физический пин `P07_04_PINS` (`001..037`) / `P07_PINS` (`001..042`) и синхронизация `ci.yml` (`p07-` pin `720`).
- **Границы приёмки и статус коммита:** Только композиция `T` (клиентские адаптеры не подключены, live-приёмка не выполнялась, release `R` маршруты P07 не регистрирует, рабочая БД не мигрировалась, реальных ПД нет). Код `05a/05b` (`038`–`039`) и `06a–06c` (`040`–`042`) остаётся в рабочем дереве без приёмки владельца; локальный коммит P07-04 не создавался в соответствии с [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md) из-за неразделённых изменений `05`/`06` в общих отслеживаемых файлах.

## 03.12.2026 — P07-03 принят владельцем; документы P07-04 и P07-05 приняты

- **Приёмка P07-03.** Владелец принял выполнение срезов **P07-03a** и **P07-03b** 03.12.2026 в изолированной композиции `T`. Основание — PR #6 (`17737f8`) плюс remediation после независимых аудитов: SQL-guards в миграциях `034`/`035`, исправления A1 (`03a`), A1.2/A3/authz/crypto (`03b`), регрессии §6 и синхронизация `ci.yml` (`p07-` pin `403`). Прогресс P07 — **7 из 16** срезов (44%).
- **Приёмка документации P07-04.** Владелец принял контракт 04, контракт 04c и спецификацию 04 редакции 0.5. Это приёмка документов, а не кода: реализация `04a`/`04b`/`04c` не начата, тесты и PostgreSQL для неё не запускались, старт каждого среза требует отдельного указа.
- **Приёмка документации P07-05.** Владелец принял спецификацию 05 редакции 0.5 и контракт 05 редакции 0.7 (решения D77–D87, D93–D99, [журнал аудита](docs/P07-05-AUDIT.md)). Это приёмка документов, а не кода: реализация `05a`/`05b` не начата, старт `05a` — после приёмки кода P07-04 (D93) и отдельного указания владельца.
- **Границы приёмки.** Клиентские адаптеры не подключены, live-приёмка Telegram, VK и MAX не выполнялась, release composition `R` не регистрирует маршруты P07, рабочая БД не мигрировалась, реальных ПД нет. Exact-SHA Linux CI Gate для коммита приёмки выполняется после публикации и не заменяет приёмку владельца.
- **Документация.** Добавлены [`docs/INDEX.md`](docs/INDEX.md) как навигатор по документации и [`docs/COMMIT-PROTOCOL.md`](docs/COMMIT-PROTOCOL.md) с вынесенным протоколом коммитов; `AGENTS.md` сокращён до правил и ссылок на них. Исправлена повреждённая строка таблицы `P07-05a`/`P07-05b` в [плане P07](docs/P07-PLAN.md).



## 03.12.2026 — P07-03: полный remediation после независимого аудита `main` (`17737f8`)

- **Решения владельца:** одобрены оба history-only исключения Gitleaks (`d087ebc1`, `30116ad2`) для синтетических тестовых UUID; исправления SQL-guards внесены напрямую в миграции `034`/`035` с переснятием `P07_PINS`; при истечении кода А1.2 черновик автоматически переводится в `EXPIRED` и скрывается из живой очереди `listPreliminary`.
- **SQL/DDL (`034`, `035`, `p07-profile-catalog.ts`, `preliminary-maintenance.ts`, `request-phone-history.ts`):** добавлены `UNIQUE (event_id)` и проверка `resulting_version`/`current_contact_revision_id` в `request_contact_attestations_guard` и `request_phone_link_challenges_guard`, `REVOKE ALL` для новых trigger-функций, регистрация всех функций в `P07_FUNCTIONS`, расширение `aad_context` до `varchar(256)`, `intake_call_throttle_buckets_guard`, D66-триггеры и заморозка терминальных полей.
- **03a (`channel-link.ts`, `channel-link-envelope.ts`, `continuation.ts`, `service.ts`):** проверка актуальности `consentDocumentVersionId` и `syntheticChannel` на `CLAIM`, `readChannelLink` без CSRF, `creatingRequest: true` в `confirmChannelLink`, pre-checks до `decideContinuation`, `REVOKED -> LINK_ALREADY_USED`, `token_key_id` для ротации `IDEMPOTENCY_HMAC`, replay-bypass в `spendClaimAttempt`, `SET CONSTRAINTS ALL IMMEDIATE` и фикс Б3.1 в `confirmedOriginOwnership`.
- **03b (`preliminary-envelope.ts`, `authorization.service.ts`, `role-policy.ts`, `preliminary.ts`, `service.ts`):** `PRELIMINARY_KIND`, `PreliminaryEnvelopePort`, `schema`+`kind` в AAD, обязательный `receiptTarget` в `withP05Command`, перевод А3 на `withP05` + `requests.read` + `historicalLive()`, проверка `decide('BindPhoneRequestEndpoint')` до `ifMatch`, token+endpoint-scoped `isPhoneBindRecorded`, маппинг `FileLifecycleError` в `staffCall`, `T_quota` для `CreatePreliminary` и скрытие derived-only из `catalogEntry`.
- **Тесты и CI:** добавлены недостающие тесты §6 (`p07-upgrade-db`, `p07-effect-guard-db`, `p07-preliminary-db`, `p07-preliminary-authz-db`, `p07-channel-link-db`, `p07-preliminary-unit`, `p05-intake-http`), регрессии раунда 2, 3 и внешнего аудита (`retention.ts` open-draft interlock, закрытый enum `cancelled_reason`, staged `keySlots`, `LINK_EXPIRED` race, `LINK_SESSION_MISMATCH` logger, SQL guard, `spendClaimAttempt`, `AMBIGUOUS`, `SYNTHETIC_TEST`, `requestEffectsHistoryComplete`, `EXISTING`/`CONTINUED`/`ISOLATED`); обновлён `ci.yml` (`id: p07-verify`, пин `403`). Позже в тот же день владелец принял выполнение P07-03 (см. запись выше).

## 03.12.2026 — P07 test fixtures: восстановлен UUID-контракт AAD

- После run [47045644644](https://github.com/Good-Eli/fixlevelup/actions/runs/47045644644) установлено, что четыре падения envelope unit tests вызваны предыдущим CI-исправлением: строковые `link-fixture-a/b` не удовлетворяют валидатору AAD в `channel-link-envelope.ts` (36 hex/hyphen символов).
- Возвращён исходный UUID для `LINK_ID`; второй идентификатор строится детерминированной заменой префикса, сохраняя формат UUID и не возвращая второй буквальный UUID, на котором сработал Gitleaks.
- Это исправление тестовой фикстуры, production crypto/validation contract не меняет. Требуется новый exact-SHA полный Gate.

## 03.12.2026 — Gitleaks: закрыто повторное срабатывание на UUID в P07 test

- **Точная причина:** артефакт security job run [47043344666](https://github.com/Good-Eli/fixlevelup/actions/runs/47043344666) на SHA `2fe5f443` показал один `generic-api-key` в current tree (`apps/api/tests/p07-channel-link-unit.test.ts:72`) и тот же finding в истории commit `30116ad2c98948b78eb4bf86d6ae5bc7e2497046`. Это тестовый UUID, не credential.
- **Текущее дерево:** оставлен исходный валидный UUID `LINK_ID`. Второй link ID в регрессии детерминированно получается заменой двух первых hex-символов, поэтому это другой UUID без второго UUID-литерала. Это сохраняет контракт `channel-link-envelope.ts`, где AAD требует 36 символов из hex и дефисов; произвольные строки здесь недопустимы.
- **История:** HEAD-замена не удаляет finding из полной Git history. Добавлено отдельное history-only исключение для одного неизменённого blob: commit `30116ad2c98948b78eb4bf86d6ae5bc7e2497046`, path `apps/api/tests/p07-channel-link-unit.test.ts`, line 72, rule `generic-api-key`, blob SHA-256 `ed80978b3ab5f2a39e164314c624a17ec0f3ac111f9c6a2b4d08377ee5fa0e99`. Исключение не действует на current tree, другой commit, строку, файл или изменённый blob; прежние исключения сохранены.
- **Регрессии:** scanner tests проверяют точный commit fingerprint и отказ при отсутствии blob-hash evidence. Широкое подавление правила и обычный Gitleaks allowlist не добавлялись.
- **Статус:** исправление закоммичено отдельно; новый exact-SHA security scan ещё должен подтвердить PASS. Это не меняет статус приёмки P07-03.

## 03.12.2026 — P07-03: исправление CI после exact Actions run

- Проверен [run 46941223801](https://github.com/Good-Eli/fixlevelup/actions/runs/46941223801) на SHA `5ac676e9` (ancestor текущей вершины ветки). Причины: фактический Vitest inventory 49 вместо ошибочно закреплённых 53; role phase IDs не проходили schema-tag limit 12; lint error `no-unnecessary-condition`; пять P07 `LINK_*` codes отсутствовали в OpenAPI parity map.
- Исправлены checker/inventory (49), phaseTag bound (32), отдельный `RequestOfferFixture` schema suffix bound (16 → 40, итоговая длина не более 58 байт), role-map runtime guard, OpenAPI/runtime parity и evidence tests для `locations`.
- Secret scan показал один и тот же синтетический UUID в `apps/api/tests/p07-channel-link-unit.test.ts:72` в current tree и истории. UUID заменён; старый файл защищён точным history-only исключением, закреплённым за commit/path/line/rule/blob SHA-256. Это не credential. Исключение ограничено одним историческим blob и не распространяется на текущее дерево; его явное одобрение владельцем ещё ожидается. Чистый Gitleaks rerun ещё не подтверждён; broad ignore не добавлялся.
- **Статус:** follow-up run `47037201020` на предшествующем SHA подтвердил проблему offer-fixture schema suffix и два устаревших evidence assertions; они исправлены на текущей вершине candidate. Новый exact-SHA run для этой версии ещё не завершён. P07-03a/03b не приняты; P07 остаётся 5/16.

## 02.12.2026 — P07-03: аудит candidate и исправления до CI Gate

- **Область:** ветка `p07/channel-identity-2026-12-01`; implementation candidate 03a/03b. Код изменён только в этой ветке; `main` не затронут.
- **Исправления:** A3 `bindPhoneEndpoint` теперь проверяет одноразовый токен до выдачи различимых отказов по terms/consent; добавлены регрессии wrong-token × missing-consent. A1 `claimChannelLink` также проверяет token до deployment-environment diagnostics; добавлена регрессия для неверного и действующего токена.
- **CI remediation:** старый run 46761603374 падал по внутреннему deadline тяжёлой P05 HTTPS phase (`lawful states 2/3`), а не в P07 DB/restore (243/243 passed в том историческом запуске). State matrix и роли разбиты на bounded-фазы; MANAGER/CUSTOM проверяются под собственными principals, четыре F-origin формы сохранены. После этого checker также был синхронизирован с 53-case inventory (до этого в нём остались старые titles и 42-case pin). Нормативные тесты теперь идут в четырёх независимых PostgreSQL shards, всего семь matrix jobs параллельно; внутри одного lab оставлен один worker.
- **Коммиты remediation:** `bf73fc28` — текущий CI-sharding/checker SHA; прикладные token-order исправления A1/A3 остаются на `a4a2f8e3`. Run 46935453619 на `e7b41b8` был cancelled вместе со всеми основными jobs; acceptance и freeze завершились отказом как downstream checks. Для `bf73fc2` exact-SHA Actions run и commit statuses отсутствуют.
- **Статус приёмки:** не PASS и не owner acceptance. P07-03a/03b остаются unchecked; P07 — 5/16 принятых срезов. Требуется полный exact-SHA Gate (migration/restore, 385/385 P07 DB, 51/53 HTTPS inventory с двумя ожидаемыми skip, lint, typecheck, builds и browser proof); live-адаптеры и release R не включены.

## 02.12.2026 — P07-02 принят: продолжение истории, Б3.1 и смена номера

- **Статус:** владелец принял **P07-02a и P07-02b** 02.12.2026 в изолированной композиции T. Приёмка подэтапа не разрешает начинать P07-03 без отдельного указания владельца.
- **Схема:** миграции **032–033**, добавочные. `identity_continuations` хранит решения о продолжении истории по Б2/Б3 и границу Б4; `link_confirmations_number_change` закрывает подтверждение прежнего аккаунта по Б3.1 и смену номера по Г3. Ограничение окна Б3.1 усилено: ссылка отклоняется не только при выходе за окно, но и при `issued_at` в будущем.
- **Код:** модули `apps/api/src/requests/identity/` — продолжение истории, последующие привязки, подтверждение ссылки, смена номера и публичный API. `history/store.ts` получил разрешение собственной истории через продолжения, `intake/channel.ts` и `intake/service.ts` — путь А2 через продолжение.
- **Проверки:** семь новых наборов в `apps/api/tests` (continuation, continuation-a2, continuation-conflict, continuation-unit, link-confirmation, number-change, reissue). Гейт P07 в CI поднят с 180 до **243** тестов. Они выполняются в изолированной лаборатории, а не локально; ни один результат не заявляется здесь как PASS.
- **Побочное исправление:** в `apps/api/tests/p05-intake-http.test.ts` восстановлен повреждённый комментарий (управляющий символ вместо буквы) и увеличены таймауты двух live-проверок — 25 с до 60 с и 55 с до 120 с, чтобы ожидание истечения anchor TTL укладывалось в бюджет.
- **Границы:** клиентские адаптеры не подключены, live-приёмка Telegram, VK и MAX не выполнялась, release composition R не регистрирует маршруты P07, рабочая БД не мигрировалась, реальных ПД нет.



## 01.12.2026 — P07-01 принят: идентичность канала, согласие, происхождение заявки и ACL

- **Статус:** владелец принял **P07-01a, P07-01b и P07-01c** 01.12.2026 в изолированной композиции T. Приёмка подэтапа не разрешает начинать P07-02 без отдельного указания владельца.
- **Схема:** миграции **025–031**, все добавочные. Девять моделей Prisma: `ChannelConnection`, `ChannelEndpoint`, `PhoneIdentity`, `PhoneIdentityNumber`, `EndpointBinding`, `ChannelProof`, `IdentityActivity`, `RequestChannelOrigin`, `RequestCallPolicy`. Миграция 031 добавляет guard актора эффекта заявки.
- **Код:** периоды номера и инварианты открытого периода, разрешение собственной истории и клиентская проекция статуса, приём А2 с `channelSelection` и допуском доказательства, основания заявки и guard'ы происхождения, каталог профиля P07. Договор `@fixlevelup/p03-contracts/p07` повторяет дисциплину P05: закрытые объекты, `UNKNOWN_FIELD` вместо игнорирования, единый словарь ошибок.
- **Проверки:** 20 новых наборов в `apps/api/tests` (identity, proof, history, consent, crm-visibility, channel-submit, channel-sequence, effect-guard, effect-writer-compat, runtime-acl, restore, upgrade, source-provisioning, profile, workflow-compat и четыре unit-набора). Они требуют изолированной лаборатории и opt-in флагов, поэтому выполняются в CI, а не локально. Ни один результат не заявляется здесь как PASS.
- **CI:** workflow теперь запускается на push в **любую** ветку, а не только в `main`, поэтому каждый пуш проходит полный прогон. Гейт P07 проверяет 180 тестов БД, restore и F/S и CRM-совместимости, а также сохранность P05 intake HTTP suite.
- **Границы:** ни один клиентский адаптер не подключён, live-приёмка Telegram, VK и MAX не выполнялась, release composition R не регистрирует маршруты P07, рабочая БД не мигрировалась, реальных ПД нет.



## 29.11.2026 — уточнения пользовательских сценариев P07

В [редакции 0.6](docs/P07-SCENARIOS.md) самозвонок доступен при выборе канала, а в боте можно запросить письменное подтверждение заявки. После возвращения в группу снова видна вся совместная история. Номер управляет видимостью четырёх категорий данных и разрешением на действия по своим заявкам. Основным для уведомлений служит мессенджер заявки. Перед техобслуживанием администратор скрывает канал на сайте.

## 28.11.2026 — P07, пользовательские сценарии

Зафиксированы решения владельца о продолжении истории и командах участников группы. [Аудит](docs/P07-AUDIT.md) связывает сценарии с действующими контрактами P05/P06, проверками совместимости и границами подключения мессенджеров.

Техническая история репозитория по состоянию на 28.11.2026. Дата — дата коммитов в их локальном часовом поясе; номера релизов не назначались. Актуальные статусы P01 — в [Preflight](docs/P01-PREFLIGHT.md); контур P02 — в [RBAC](docs/RBAC.md); прогресс, трудоёмкость и все подэтапы — в [журнале подэтапов](docs/SUBTASKS.md), подробные доказательства приёмок — в [SUBTASKS-EVIDENCE](docs/SUBTASKS-EVIDENCE.md); остальные документы R3.2 сохраняют исторические формулировки этапа 0.

## 28.11.2026 — P05/P06 exact-SHA Gate и candidate freeze

Run [46122855702](https://github.com/Good-Eli/fixlevelup/actions/runs/46122855702)
завершился **13/13 jobs success** на exact SHA
`ef290da2170d05e65bd9d1fd2838a82b796e0e81`. P05 full opt-in Vitest:
**1727 passed / 53 skipped** (53 — filtered/opt-in cases, они не включены в
число passed). Отдельные четыре HTTPS matrix jobs завершились успешно:
normative inventory и три CITY role partitions, суммарно **432/432 oracle
cells**. P06 Gate: **149/149 unit/client**, **133/133 server gap**,
11/11 принятых P06 HTTPS сценариев и Chromium CRM browser proof.

Freeze artifact `p05-exact-candidate-46122855702`: 722 tracked files,
Git tree `080db99000a3a50cae024fafde87caad8d1fdd40`, canonical tree SHA-256
`028eed1cddb678dca47d49a08c4a70bd12463e3cad8f0026e040b770ab08edcd`,
manifest SHA-256
`1e47dba4bb019ab0924359574d09e291e60ef6eda257bc313142e6c5a1195ab4`.
Это доказательство `workflow_dispatch` для SHA `ef290da`, а не CI
последующего коммита и не production readiness.

Commit `58d4782` добавляет строгий P05 matrix checker: exact titles каждой
partition, status=passed для обязательных тестов, inventory из 42 cases,
точный filtered/skipped count и отрицательные regression tests. Его PR CI и
freeze ещё должны завершиться на новом HEAD; run 46122855702 не переносится
на него. P06 остаётся T-only; полный DB dump + external managed comment-slot
restore, исправление документированного web decoder gap и визуальный/
accessibility review остаются release gates.

## 28.11.2026 — P06 CI: исправлена передача server summary из lab-контейнера

В exact-SHA run `46081315700` на `38c108f3a780e1c5cc080b3aaa4bd7928a953e59`
прошли lint/typecheck/build, P03/P04/P05 wire, 149/149 unit/client и
серверные P06-проверки: 11 принятых сценариев и 133/133 gap-теста. Сам
`p06-server-gate` вывел `status: passed`, однако job завершился Failure:
workflow искал `server-summary.json` на хосте, хотя `s3test` создаёт его
в удаляемом временном контейнере. Поэтому P06 browser Gate был пропущен и
общий PASS не объявлялся.

Исправлен workflow: машинный summary теперь захватывается из stdout через
`tee`, материализуется в host evidence directory и затем проверяется
строгим условием `status: passed`. Проверки не ослаблены. Это историческое
описание устранённого CI handoff failure; последующий полный exact-SHA run
`46122855702` на `ef290da` прошёл, см. запись выше.

## 27.11.2026 — P06: объединённое gap-покрытие и строгий CI Gate

В единую ветку fix/p06-audit-findings-2026-11-27 объединены DB-boundary
follow-up и независимое расширение тестов. Добавлено 159 тестов: unit — 99,
DB/runtime-role — 8, HTTPS/races — 14, web client — 38. Реальные PostgreSQL
проверки доказывают запрет прямого DML, атомарность comment+audit, basis
recheck на COMMIT, PII audit-before-decrypt, role/scope/state, конкурентные
idempotency keys, mid-read revocation, rollback и uncertain COMMIT.

Существующий браузерный сценарий расширен: второй комментарий,
stale-ETag → 412 → refresh → retry, отзыв PII-права с проверкой очистки
экрана. Job p06-acceptance содержит строгие точные счётчики:
149 database-free unit/client tests и 133 server gap tests, 0 неожиданных
skip; плюс exact-SHA builds, wire, PostgreSQL 18.7, HTTPS/browser proof и
redacted evidence. p06-results.mjs фиксирует totals и обязательные названия
тестов, не позволяя зелёному job пропустить opt-in suites.

Исправлены два error-mapping дефекта в apps/api/src/requests/card/comments.ts:
ошибка read/decrypt slot остаётся 503 NOT_READY, но отказ final beforeOpen()
не поглощается и сохраняет авторизационный статус; определённый отказ DB/audit
при записи комментария также даёт 503 NOT_READY через отдельный SQLSTATE
58000; SQLSTATE 42501/23514 сохраняют FORBIDDEN/CONFLICT. F-2 теперь обычный
обязательный passing test, без it.fails; рядом подтверждены полный rollback
и отсутствие plaintext. Дополнительный unit test отдельно проверяет проброс
FORBIDDEN из final pre-decrypt recheck.

Локальные результаты DeepSeek для предыдущего набора были 148 unit/client,
132/132 server gap и browser 1/1. Новый объединённый набор содержит по одному
добавленному unit test и исправлению F-2; он требует повторного exact-SHA
прогона с totals 149/133. P06 PASS не объявляется до зелёного нового
GitHub Actions run на опубликованном SHA. P06 остаётся T-only; полный DB dump
+ managed comment-slot restore — отдельный blocker до R/реальных ПД.

## 27.11.2026 — P06 follow-up audit remediation (исторический статус до exact-SHA Gate)

Отдельная ветка `fix/p06-audit-findings-2026-11-27` закрывает найденные
после исторической приёмки defence-in-depth замечания: запись внутренних
комментариев перенесена в узкую DB-функцию с атомарным аудитом и независимыми
проверками P05/CITY/GLOBAL; прямой DML runtime запрещён; запрос реестра
ограничен 512 кандидатами с отказом без частичной страницы; основание и staff
session повторно проверяются непосредственно перед расшифровкой комментария.
Добавлен обязательный P06 CI Gate (линт, typecheck, сборки, opt-in server/load
и HTTPS browser). На момент этой записи PASS ещё не был выдан: ожидался прогон на exact SHA и
проверка fault-injection тестов отказа PII-аудита. Этот исторический статус
был заменён успешным точным прогоном 46122855702 на `ef290da`. P06 остаётся только в T; полный P06 restore dump+managed
comment slots — отдельный blocker до переноса в R/реальных ПД.

## 27.11.2026 — P06 закрыт: 4 из 4 приняты, ASTRA PASS P06

- **Статус:** P06 открыт отдельным поручением владельца и закрыт 27.11.2026 в
  границах изолированной композиции T. Четыре локальных коммита: реестр
  `c6ff390`, карточка и комментарии `e2389e4`, поиск `a717fe4`, дашборд
  `affa0ce`. Каждый подэтап прошёл отдельный адресный аудит GPT‑6.2‑Astra с
  вердиктом PASS; затем отдельный полный статический аудит P06 от базы
  `e7dbd61` — **ASTRA PASS P06**. Владелец принял все четыре подэтапа.
- **P06-01 — реестр** (`c6ff390`): `GET /api/v1/requests` с фильтрами `from`,
  `to`, `status`, `urgency`, `categoryId`, `districtId`, `sourceId`,
  `contactMode`, `provider`, `limit`, `cursor`; `GET /api/v1/requests/filters` —
  закрытые списки категорий, районов и источников; экран `/crm/requests`.
  В выборку попадают только заявки с неотозванным исходным согласием формы или
  действующим основанием ручного ввода; отзыв во время чтения даёт
  `503 NOT_READY` без частичной страницы. Keyset-пагинация по
  `created_at DESC, public_number DESC` с микросекундной точностью, курсор
  привязан к версии города и фильтрам.
- **P06-02 — карточка, история и комментарии** (`e2389e4`):
  `GET /api/v1/requests/{id}/card` и `…/events`; история до 100 последних
  событий без данных автора, тела команды, идентификаторов сессий и контактов.
  Телефон показывается только по нажатию «Показать контакты»: сервер до
  расшифровки подтверждает запись аудита без открытых значений и заново
  проверяет основание, а без действующего разрешения на звонок номер не
  возвращается. Комментарии пишутся зашифрованными, повтор с тем же ключом
  идемпотентности не создаёт дубль.
- **P06-03 — поиск** (`a717fe4`): `POST /api/v1/requests/search` с телом ровно
  `{kind, query}` для `number`, `name`, `phone`. Номер ищется по существующему
  публичному номеру; имя нормализуется (NFC, нижний регистр, схлопывание
  пробелов), «Е» и «Ё» различаются; телефон требует полного международного
  формата. Для имени и телефона дополнительно нужно городское
  `customer.pii.read`. Индекс хранит HMAC‑SHA‑256 токены отдельным 32‑байтным
  ключом с доменом среды, поколения, города и поля; ротация переключает
  поколение атомарно, старый экземпляр отклоняет поиск и запись прежним ключом.
  Отзыв основания удаляет обе проекции в транзакции отзыва.
- **P06-04 — дашборд и снимок реестра** (`affa0ce`): `GET /api/v1/crm/dashboard`
  с `asOf`, `definitionsVersion=p06-v1`, границами местного дня, состояниями
  метрик и ссылками готовых показателей. Счётчик и список используют один
  снимок, поэтому цифра сходится с выборкой, на которую ведёт. Показатели,
  зависящие от назначений, визитов, смет, отчётов и доступности мастеров,
  помечены `not_ready` до P09/P11/P12.
- **Проверки:** сборки API/Web/Mini App на каждом снимке; 11 серверных
  сценариев P06 в изолированном PostgreSQL с реальным HTTPS; 66 веб-тестов;
  Chromium-сценарий от дашборда и списка по снимку через реестр и поиск к
  карточке, истории, комментарию и защищённому показу контактов. В PostgreSQL
  проверены границы московского дня, 23- и 25-часовые сутки в Берлине и обе
  половины исторической повторённой полуночи в Гаване. `EXPLAIN ANALYZE`:
  реестр 2,843 мс, сборка снимка и сверка версий 3,835 и 2,986 мс — без
  авторизации и HTTP.
- **Границы:** маршруты P06 (`/requests`, `/filters`, `/search`,
  `/requests/{id}/card`, `/crm/dashboard`) зарегистрированы только в композиции
  T; release R их не содержит, что подтверждается отдельным тестом границы R/T.
  Поиск работает по точному совпадению — частичных совпадений, поиска по адресу
  и по тексту нет. Индекс поиска — производные данные: исходные ячейки,
  резервные копии и полное обезличивание остаются за P13P. Рабочая БД не
  мигрировалась, реальных ПД нет.

## 27.11.2026 — FULL P05 PASS; owner acceptance 4/4

- **Приёмка:** P05-01…P05-04 реализованы и приняты владельцем (4/4) в
  synthetic scope. P05-01 сохраняет ранее зафиксированную историческую
  acceptance (`f2caab05`); P05-02/P05-03/P05-04 приняты владельцем
  27.11.2026.
- **Эквивалентность ревью:** владелец прямо признал ChatGPT
  `PASS — FULL P05` эквивалентом требуемого `PASS — FULL ASTRA P05`.
  Это owner-authorized equivalence, а не заявление о проведённом отдельном
  Astra-run.
- **Точный technical Gate:** run [45953489126](https://github.com/Good-Eli/fixlevelup/actions/runs/45953489126),
  candidate SHA `0d7f60dbee1bddca63e9f1868a03ebf1230ec69f`; семь required jobs
  плюс freeze job — **8/8 success**. Freeze artifact
  `p05-exact-candidate-45953489126`, 681 tracked files, manifest SHA-256
  `f781b1facbbb2c8117e464ec4a8d24dfbaf2f9c38353a6cbc60f70a44b39dd5e`,
  canonical tree SHA-256
  `3c6ab92f01f6b1c2c5f379f60aa529da62221365f356e15e31124801f53ed8b5`.
- **Targeted proof:** CITY-RBAC × state × command — 432 cells across 9 HTTPS
  phases; both one-ticket real-engine HTTP attachment cases passed (READY
  attach+digest and refuse after retention decision); F-01 direct-DML boundary,
  PII/decrypt, partial effects/rollback, restore, migration 24/370 CHECKs,
  builds, wire and browser gates all passed.
- **P05-03:** F callback/repair submit, staff manual intake with separate
  staff evidence, channel readiness/offers (without live delivery), READY
  attachment, retention interlock and staff bridge; migration 024.
- **P05-04:** allowlisted early F/staff commands, PHONE withdrawal/cancel,
  bounded non-PII staff read, read-only waiting/cleanup selectors, OpenAPI 3.1
  and typed client.
- **Boundaries:** P05 HTTP controllers remain in isolated test composition T;
  release composition R does not register P05 routes. Migrations 023/024 were
  tested only on disposable PostgreSQL. No working DB migration, production
  deployment, real PII, public site/file byte transport, live channel delivery
  or manager notification was activated. After this documentation/policy
  amendment, run full CI and freeze again on the resulting exact SHA before
  fast-forward to `main`; no production action is authorized.

## 22.11.2026 — P04 принят полностью (4 из 4), FULL ASTRA P04 — PASS

- **Статус:** P04 открыт прямым поручением владельца 22.11.2026 на изолированных synthetic данных. [План](docs/P04-PLAN.md) прошёл безусловный Gate 0 PASS `GPT-6.2 Astra` (high); каждый подэтап получил свой PASS и адресный локальный коммит. Итоговый [FULL ASTRA P04](docs/P04-AUDIT.md) — **PASS 22.11.2026** после пяти межсрезовых исправлений; принятые коммиты не переписаны.
- **P04-01** (`d04758c`) — typed каталог и источники фиксированной цены: категории, бренды, модели, симптомы и позиции WORK/PART/MATERIAL/TRAVEL/DIAGNOSTICS с версиями, архивом и `row_version`; mapping «симптом → работа той же категории»; серии цен по `(city,item)`; append-only версии цены в `BIGINT` минорных единиц с обязательной 1:1 проекцией периода и `EXCLUDE` по пересечению; shared fence для свежего чтения цены. Миграция `019`.
- **P04-02** (`2a29c79`) — правила, диапазоны и детерминированный расчёт: политика города с явным порядком и совместимостью правил, `EVENING`/`NIGHT`/`EXPRESS`/`SURCHARGE`/`DISCOUNT`, `FIXED`/`RATE`, базы `WORKS`/`WORKS_AND_PARTS`/`ORDER_BASE`, `HALF_UP`/`DOWN`; количество канонической десятичной строкой, расчёт на `BigInt` без `Number`, неизменяемый snapshot v1 с сохранённой локальной проекцией времени. Миграция `020`.
- **P04-03** (`39d1c72`) — закрытый staff API и ручные данные Авито: права `catalog.*`, `pricing.*`, `content.external-reviews.*` с COMPANY/CITY scope, неизменяемые квитанции, `Idempotency-Key` и `If-Match`, bounded keyset-списки, один OpenAPI 3.1 и проверяемый typed client. Миграция `021`.
- **P04-04** (`30079d3`) — CRM-раздел каталога и цен и полнота 14 групп: формы create/edit/publish/archive/history с явным городом для цены, канонические ссылки P03 для зон и контента, браузерные и HTTPS-проверки.
- **Исправления FULL ASTRA P04** (`7a60d4c`) — пять межсрезовых замечаний закрыты адресно, без переписывания принятых коммитов.
- Границы: реальный [прайс](info/Прайс.txt) не читается и не импортируется, доменных сидов нет, Q06/Q09/Q10 открыты. Нет заявок, планирования, смет, оплат, публичных маршрутов и production.

## 22.11.2026 — P03-05 принят владельцем в synthetic scope, Astra Gate 2 PASS

- Владелец отдельно поручил начать P03-05, потребовал Astra после плана и после готовности и явно выбрал A: 18 личных GLOBAL-источников только исходному bootstrap-назначению, не общей роли. Astra Gate 1 — PASS после исправления шести MUST плана. Принятый baseline `225af45` опубликован: [GitHub Actions 44972705234](https://github.com/Good-Eli/fixlevelup/actions/runs/44972705234) — success только для этого SHA (реализация C/D/E — `dd87cb4`). Предыдущее поручение не начинать P03-05 ниже относится к приёмке P03-04 и заменено отдельным разрешением.
- Реализованы закрытые CRM и HTTP для географии и существующих сущностей: семь полей компании, пять справочников, FAQ/FACT/SEO, legal REQUEST_PROCESSING/MARKETING, безопасная сводка готовности. Additive `018`: каталог, личный bootstrap-источник, десять операций с минимальными квитанциями. Общий `@fixlevelup/p03-contracts` — внутренний ESM без внешних зависимостей. Нет сохраняемого черновика настроек/справочника/контента/документа: только явная публикация неизменяемой версии; прежние географические черновики сохранены.
- Независимый migration proof — PASS: 18 миграций / 188 CHECK. Первое source review Gate 2 выявило четыре MUST (staff v0, связка snapshot+V формы, авторизация старой цели/типа до 409, предупреждение о действии CITY role grant на всех членов роли). Четыре исправления повторно сверены в source review; адресно подтверждены management API 19/19, Web 23/23 (16+7), geography 5/5 и restore 1/1. Полный E927/927 в73файлах, browser150/150 и real HTTPS smoke1/1 прошли. После E изменены только два Legal React keys и QA fixtures; follow-up Web23/23, production build, workspace typecheck/lint пройдены. Окончательный полный Astra Gate 2 — PASS, открытых MUST нет; [точные доказательства](docs/P03-05-CONTRACT.md#4-итоговые-доказательства-22112026). Владелец принял P03-05 22.11.2026; P03 — 100% (5 из 5 приняты). Отдельный полный аудит Astra P03-01…P03-05 — окончательный PASS после двух межсрезовых expiry-исправлений, E933/933 на неизменном дереве и нового HTTPS smoke1/1. Прежний 932/933 сохранён как неуспешный; без изменений исходников выполнен отдельный полный повтор. [Общий аудит и граница доказательств](docs/P03-AUDIT.md). Commit и обычный push в GitHub прямо разрешены владельцем после общего PASS; `7799b86` опубликован, [GitHub Actions 44983060539](https://github.com/Good-Eli/fixlevelup/actions/runs/44983060539) — success (прогон 28).
- Нет новых файловых HTTP, клиентских intake/F, `ADDRESS_COVERAGE` HTTP, external reviews, privacy cases, P04/P09/providers, реальных ПД, default TTL/retention или production. Рабочая БД не мигрировалась.

## 22.11.2026 — P03-04 полностью принят владельцем во внутреннем synthetic scope

- **Статус:** владелец принял весь P03-04 после полного Astra A→E PASS. C/D/E implementation: `dd87cb45fcdb828dc51995409a049b4f2af01063`; 113 файлов, без изменения исторических SQL014/015. Все три межсрезовых MUST закрыты, E — 876/876 в 66 файлах без пропусков. P03 — 80% (4 из 5 приняты); P03-05 не начинать. Публикация и GitHub CI проверяются после push; [контракт и evidence](docs/P03-04CDE-CONTRACT.md#6-current-status-and-evidence).
- Миграция `016` `20261122000200_file_processing_access` — аддитивно: три UNIQUE-индекса как FK-targets для существующих неизменяемых строк, таблицы `file_runtime_epochs`, `file_privacy_controls`, `file_sanitized_attempts`, `file_publications`; runtime epoch не сеется.
- Миграция `017` `20261122000300_file_privacy_deletion` — расширяет `file_privacy_controls` полями hold/delete/ledger и добавляет `file_delete_items`; дефолты описывают прежнее открытое состояние, а не политику хранения.
- Модули `apps/api/src/files/`: `file-processing` (локальный decoder, структура изображения, protocol), `file-lifecycle` (публикация, processing registry/evidence, budget), `file-access` (метаданные и выдача потоком по тикетам), `file-privacy` (retention, hold, delete claim/deletion, broker), `file-restore` (инвентарь, объекты, записи, rescrub), `file-ledger` (кодек, verifier, PG-ledger).
- Инфраструктура: `infra/file-processing` (Dockerfile воркера, ClamAV-сборки, launcher, preflight, OCI-отчёт), `infra/file-ledger` (отдельная PG-база, SQL ledger и роли), `infra/file-restore` (ресурсы restore-прогона).
- Одиннадцать новых тестовых файлов (`file-lifecycle-*`, `file-privacy-*`, `file-processing-*`, `file-access`, `file-ledger`, `file-restore`) и три фикстуры; отдельные скрипты проверки миграций `016`/`017`. Прямая runtime-зависимость `sharp@0.35.5`.
- **Промежуточная запись 22.11.2026 (историческая):** первоначально `typecheck` всего workspace — exit 0; два unit-файла под `--pool=threads` — 5 passed / 11 skipped. **Тогда ещё не были проверены:** полный Vitest (форки-пул падал с `spawn EPERM` в песочнице), migration proof `016`/`017`, Playwright, реальные ClamAV/Sharp, ledger-цепочка и restore. HTTP-маршрутов в `files/**` нет, signed URL, реальные ПД и production не добавлялись.
- Границы: нет HTTP/DI-маршрутов, signed URL, staff/client issuance, real PII или production. Security E PASS ограничен точными scanner/decoder digest и offline entrypoint; это не «0 CVE» или production approval для произвольного Node/updater/новых image rebuilds. Q02/Q12/Q13/Q16 и P03-05 остаются открытыми.

## 22.11.2026 — историческая запись приёмки P03-04B1+B2

- Обязательный **Astra PASS по B1** получен до создания B2. После реализации B2 первое Astra review выявило 3 MUST FIX; они адресно исправлены, повторный read-only вердикт — **PASS для B2**, блокеров в согласованном synthetic scope не осталось. Владелец принял B1+B2 22.11.2026 и разрешил коммит/push в GitHub; отдельно поручено завершить оставшиеся C/D/E.
- Внутренний private S3 adapter и [координатор](docs/P03-04B2-CONTRACT.md): durable регистрация до чтения source, COMMIT dispatch до PUT, bounded PUT+полный GET по actual bytes/SHA-256, exact original GIVEN/post-IO authorization и один `QUARANTINED` binding. Retry использует новый ключ, UNKNOWN остаётся учтённым; restart reconciliation — только зарегистрированный GET, без авто-привязки или освобождения по 404.
- Итог: **767/767 Vitest в 56 файлах**, оба real PG/S3 opt-in без skipped; B1 52 + B2 36 адресных проверок. **15 миграций/149 CHECK**, populated014→015/fresh/replay/drift/column ACL — PASS. generate/typecheck/source-lint/API-Web-Mini App builds, dependency525/audit0, secret scan/diff — PASS. В принятом B migration014/hash и код A не менялись; новая015 применялась только к изолированным тестовым БД.
- Одна прямая API runtime-зависимость `@aws-sdk/client-s3@3.1172.0`; дополнительных package identities нет. Нет HTTP, READY, scanner/EXIF, выдачи, DELETE/restore или real PII/production. Q02/Q12/Q13/Q16 открыты. Принят и опубликован именно B1+B2: `e44fae8d44c20bf430fc4ee67e8d8d85a1a47706`, [GitHub Actions 44960486563](https://github.com/Good-Eli/fixlevelup/actions/runs/44960486563) — success. Прогресс P03 на момент приёмки B составлял 60% (3 из 5).
- Локальный verification capacity fix: ignored Compose override `shm_size:512m` только postgres service, тот же named volume и подтверждённая прежняя database/system identity; без удаления БД/томов/сегментов и без изменения committed infra config. Это устранило ENOSPC при live PostgreSQL statistics DSM; не DB migration/deploy.

## 21.11.2026 — историческая запись приёмки P03-04A

- P03-03 зафиксирован локально в `9116812` (48 файлов, без push); отдельно сохранена пользовательская пояснительная таблица SUBTASKS. Перед стартом P03-04 план проверен `GPT-6.2 Astra` (high); [план и замечания](docs/P03-04-PLAN.md) отделяют первый срез от полного P03-04.
- Миграция `014` добавляет `file_upload_intents`, immutable owner/policy/exact-consent snapshot и только RESERVED→CANCELLED. Внутренние F-owned reserve/read/cancel порты требуют raw proof, явный READ COMMITTED, текущий точный GIVEN и DB-clock после ожиданий; quotas считают незавершённые резервы. Policy обязательна, idempotent replay не расходует вторую квоту. Audit/outbox транзакционны.
- **Статус:** 21.11.2026 владелец принял только срез A (no-byte, RESERVED→CANCELLED) в synthetic внутреннем scope. Финальные результаты: **679/679 Vitest в 50 файлах** (40 unit + 17 реальных PostgreSQL), **14 миграций и 138 CHECK** fresh/013→014/replay/drift/ACL, SQL014 SHA-256 `2ec24c3365b4681859cd11d4fc7dd031fc487d410ff695692f4a2ec650bb4377`; workspace typecheck, source-lint и production builds API/Web/Mini App — PASS; secret scan/diff/whitespace — PASS. Во время адресных исправлений schema не менялась, новых зависимостей в срезе A нет. Предыдущий gate 670/670 в 50 файлах (34 unit + 14 PG) и первое read-only ревью без приёмки сохраняются как исторические. Повторный read-only вердикт Astra — **PASS**, все три MUST FIX и SHOULD закрыты. Принятый срез A зафиксирован отдельным локальным коммитом `7d92122`, без B.
- Это не загрузка файлов: нет object key/S3 IO/SDK/scanner/EXIF/READY/download/delete/restore, новых зависимостей или HTTP; staff-owner FK — только будущая форма, runtime staff INSERT запрещён. На эту дату P03-04 целиком ещё не был завершён: был принят только внутренний срез A, а прогресс составлял 60% (3 из 5). На момент приёмки A реализация B была приостановлена до отдельного предложения; затем владелец разрешил B1+B2 с обязательными Astra gates (итог выше). Принятый A-коммит не включает B. Q02/Q12/Q13/Q16 остаются открытыми.

## Принят — P03-03: внутренние порты настроек, справочников и согласий

- Подэтап открыт прямым поручением владельца 21.11.2026 после принятого P03-02. Добавляется слой данных и внутренние типизированные порты: nullable ревизии настроек компании со ссылками на reviewed политику, малые типизированные справочники (`CALLBACK_INTERVAL` — в городе, остальные — в компании), контент COMPANY/CITY с источником значения, юридические документы и append-only события согласия, минимальный pre-submit anchor доверенной серверной сессии. Контракт — [P03-03](docs/P03-03-CONTRACT.md), решение — [DECISIONS §24](docs/DECISIONS.md#24-p03-03--внутренние-порты-настроек-справочников-и-согласий).
- **Границы, которые не расширяются:** нет HTTP-маршрутов, capability, ролей и CRM-форм (P03-05), нет intake/submit и выпуска F-сессии (P05), нет файлов (P03-04). Q02/Q13 остаются открытыми: срок жизни anchor задаёт вызывающая политика без TTL по умолчанию; сроки хранения не выдумываются — в настройках компании хранятся только `security/retention/upload/legal_review` policy refs как reviewed provenance, а не сами правила. Юридические документы хранят неизменяемый текст: synthetic-тесты создают документы со своим текстом, реальные тексты утверждает владелец. `ADDRESS_COVERAGE` — зарезервированное слово словаря без live-включения: нет реального документа, seed и маршрута; synthetic-вставка для проверки раздельности целей допустима.
- **Статус:** 21.11.2026 в 21:34 владелец принял P03-03 в synthetic внутреннем scope после адресной доработки трёх замечаний независимого ревью. Актуальное evidence принятого среза — 13 миграций и 121 CHECK, полный Vitest **622/622 в 48 файлах**, 39 configuration + 36 legal случаев; исправления: READ COMMITTED-изоляция legal-транзакции, точный `timezoneCityVersionId` источника и повторная проверка expiry после document lock. typecheck/source-lint/сборка PASS; Playwright не запускался (frontend не менялся), внешний CI, deploy и push не выполнялись. Предыдущий прогон 610/610 в 48 файлах и 39 configuration + 24 legal случаев относится к срезу до возврата на доработку и сохраняется как исторический. Принятый срез коммитится отдельным локальным коммитом; SHA не заявлен. P03 — 60% (3 из 5 приняты). Q02/Q12/Q13/Q16 остаются открытыми; публичных файлов и intake нет.

## Принят — P03-02: районы, зоны и территориальные полномочия

- Миграции `011` и `012` добавляют версионированное покрытие зон и два разных вида назначений: административные города сотрудника и датированные допуски мастера к работам. Чужие городские ссылки и изменение опубликованной версии запрещены. Публикация черновика требует актуальных версий самого черновика и зоны.
- Первый подтверждённый администратор автоматически получает пять географических прав на своё исходное назначение. Это не выдача прав всем ADMIN. Менеджер может редактировать черновики или допуски только при явных правах в назначенных городах; мастер получает только свою действующую сводку. Успешная запись, аудит, outbox и квитанция для безопасного повтора фиксируются вместе. Контракт и проверка — [P03-02](docs/P03-02-ACCESS.md).

## Принят — P03-01: город и его опубликованные настройки

- P03-01 принят владельцем 21.11.2026. Добавлены схема городов и неизменяемые ревизии, связь primary city с настройками компании и серверное чтение контекста `SINGLE_CITY`. Город определяется только в режиме `SINGLE_CITY`, если он одновременно основной и единственный активный. При другой конфигурации подстановки нет.
- Это синтетический первый подэтап, не открытие приёма заявок. Миграция не создаёт городов и не выдаёт `CITY`-полномочий. P03-02 разрешён к планированию; [план и точки приёмки P03](docs/SUBTASKS-EVIDENCE.md#p03--доказательства-состав-и-приёмки-по-подэтапам) сохраняют остальные gates.

## 20–21.11.2026 — контур сотрудников P02 (P02-01—P02-06)

Шесть подэтапов: контракты доступа, учётные записи, веб-аутентификация, серверная авторизация, Telegram-вход мастера и управление доступом. Каждый открывался отдельным разрешением владельца. Доменных сущностей заявок, каталога, расписания и клиентских каналов это не добавляет.

- **P02-01 — контракты и минимальная модель доступа** (`a50bb04`, только документы): администратор и менеджер входят в веб-кабинет, мастер — через Telegram Mini App, клиент — через TG/VK/MAX. Канал входа сам по себе прав не даёт; staff-права отделены от клиентских request grants; обязательны default deny и запрет самоэскалации. Q03/Q12/Q17 фиксируются открытыми, а не решаются молча. Детали — [DECISIONS §21](docs/DECISIONS.md#21-p02-01--модель-доступа-и-контракт-каналов).
- **P02-02 — учётные записи и bootstrap** (`02766f6`): таблицы `staff`, `staff_web_credentials`, `staff_bootstrap_marker`. Первый администратор создаётся одноразовой консольной командой — без пароля по умолчанию и без открытой регистрации; повтор запрещён атомарным marker. Отдельная команда `staff:recover` меняет забытый пароль существующего ACTIVE ADMIN. Пароль хранится как Argon2id PHC. Мастеру веб-пароль не создаётся.
- **P02-03 — веб-аутентификация M/A** (`7c56302`): `POST /api/v1/auth/login`, `GET /auth/me`, `POST /auth/session/renew`, `POST /auth/logout`, `POST /auth/password/change`. Сервер хранит только SHA-256 хеш токена; cookie `__Host-` с Secure/HttpOnly/SameSite=Strict; проверяются точный Origin и session-bound CSRF. Сессия живёт 30 минут простоя и не более 12 часов; renew атомарно меняет токен, не продлевая абсолютный предел. Пять неудач по логину за 15 минут плюс лимит источника. Web auth выключена, пока не задан `WEB_AUTH_ENABLED=1` с полной валидной конфигурацией.
- **P02-04 — серверная авторизация** (`0041698`, `24944dc`): типизированный staff principal из проверенной сессии, guard с `@RequireCapability`, default deny. Для записи сессия, состояние сотрудника и права перепроверяются под блокировками в одной транзакции с самой операцией. Guard зарегистрирован в DI явно: отсутствие зависимости падает на старте приложения, а не при первом запросе, поэтому проверка прав не может молча выродиться в доступ без авторизации.
- **P02-05 — Telegram-аутентификация мастера** (`f1045e6`, hotfix-и `6946a1b`, `d05b664`): проверка подписи `initData` по официальному алгоритму с сравнением за постоянное время и контролем `auth_date`. Обмен возможен только по заранее существующей активной связи `staff_telegram_links` и только для ACTIVE TECHNICIAN; в базе хранится digest, не сырые данные. Сессия привязана к конкретной строке связи, поэтому перепривязка гасит старую сессию, а grace-повтор не воскрешает её и не продлевает TTL. Автоматического веб-логина нет.
- **P02-06 — управление доступом и жизненный цикл** (`8f0b204`): каталог permissions, роли, назначения, их API и раздел CRM `/crm/access`; контракт — [RBAC](docs/RBAC.md). У сотрудника одна текущая роль; наследования, индивидуальных grants и кэша полномочий нет; пять прав защищённые. Все RBAC-записи берут одну `pg_advisory_xact_lock` до строк субъекта и цели, защита последнего активного ADMIN действует и в API, и в БД. Cutover-миграция `009` требует остановки писателей старой версии, отзывает прежние runtime-привилегии на `user_permissions` и не повышает legacy-гранты до административных.

**Ограничения контура.** `CITY` не выдаётся: принадлежности сотрудника и объекта городу ещё нет. Первичной привязки Telegram к сотруднику нет, поэтому реальный Telegram-вход не используется. Нет инструмента выпуска web credential новому сотруднику. Списки отдаются целиком, без cursor pagination. Откат на старый бинарник после cutover невозможен. Ручная проверка bootstrap/recovery в настоящем TTY, живой Telegram E2E, доверенный HTTPS reverse proxy и согласование обработки ПД остаются открытыми gates.

**CI по этим коммитам.** Прогоны 12–14 завершились failure: добавленные по запросу владельца информационные patch-файлы в `info/` срабатывали в secret scan. В проверенном прогоне [44804420059](https://github.com/Good-Eli/fixlevelup/actions/runs/44804420059) единственная упавшая задача — «Scan repository and all available Git history for secrets», остальные три — success. Патчи удалены, а для единственного false positive добавлено исключение, привязанное к commit/path/line/rule и к SHA-256 blob-а. Прогон [44815347477](https://github.com/Good-Eli/fixlevelup/actions/runs/44815347477) на commit `8f0b204333395dcee1a1808b703a4dfbdce9efa9` завершился успешно. Это подтверждение конкретного SHA, а не production readiness.

## 20.11.2026 — технический foundation

- **Workspace и база:** создан приватный pnpm workspace с техническими заготовками API/worker, Web и Mini App, общими настройками TypeScript, lint, тестирования и сборки. Добавлены изолированная dev PostgreSQL, Prisma tooling и технические SQL-миграции audit/outbox; отдельные роли миграций и runtime ограничивают права, audit доступен runtime только для чтения и добавления. Предусмотрены проверки fresh/upgrade/replay, drift, транзакций и ограничений на синтетических данных. Доменные таблицы и бизнес-функции не добавлены. (`2325c21`)
- **API и worker:** readiness проверяет доступ runtime-role и совместимость технической схемы, liveness не зависит от БД. Добавлен технический outbox с атомарным claim, lease, ограниченными повторами и fencing по владельцу и поколению. Реестр обработчиков пуст: реальные сообщения не отправляются, exactly-once доставка не обещается. (`fbfbc4a`, `af93f45`)
- **Локальное S3 и восстановление (P01-01.10B):** добавлен приватный single-node Garage для разработки и проверки S3 subset. Отдельный synthetic drill выполняет логический backup/restore PostgreSQL и объектов с проверкой хешей и прав в изолированной цели; это не production backup, не PITR и не доказательство согласованного snapshot при параллельных записях. (`7fe5bba`, `5e32e6b`)
- **Linux и браузеры (P01-01.11A–C):** документированы локальные offline build/runtime proof с настоящими POSIX SIGINT/SIGTERM и отдельная изолированная Linux-интеграция PostgreSQL и Garage. Технические страницы Web и Mini App проверены Playwright в Chromium, Firefox и WebKit на desktop и mobile viewport; это не проверка реальных устройств или бизнес-сценариев. (`2ab41f3`, `5b2258e`, `cd8ca7e`)
- **CI (P01-12A):** добавлен GitHub Actions pipeline технических проверок, включая Linux proofs, browser smoke, контроль зависимостей/лицензий и секретов; исходные материалы перенесены в `info/`. Remote run [44671802032](https://github.com/Good-Eli/fixlevelup/actions/runs/44671802032) для push-коммита `94bc0c2573e5809ff9313055ff36ca25537f4877` завершился успешно. Это подтверждение конкретного прогона, не production deployment или приёмка продукта. (`94bc0c2`)
- **P01-12B.1 — README, license evidence и future Git identity:** подготовлены корневой README и технический review 29 exact dependency/license identities. Все 29 сопоставлены с frozen lockfile/snapshot graph; upstream evidence и недостающие архивные/артефактные проверки перечислены в [license review](docs/THIRD_PARTY_LICENSE_REVIEW.md). F06 остаётся PARTIAL до фактического deployment SBOM, notices и legal distribution review. Для F07 выбран ID-based noreply для будущих коммитов; настройку нужно применить локально по [инструкции](docs/F07-LOCAL-GIT-IDENTITY.md). История не переписывалась. Проверен CI run `44675339571` на `b42e0ef` (4/4 jobs success). Подэтап подготовлен к приёмке.

Локальные доказательства и их ограничения описаны в [Linux proof](infra/linux-proof/README.md), [Linux integration](infra/linux-integration/README.md), [browser proof](infra/browser-proof/README.md) и [backup drill](infra/backup/README.md). Реальные пользовательские данные, интеграции мессенджеров и production readiness не заявляются.

## 20.11.2026 — последующая актуализация P01

- **P01-12B.1.1:** исправлена привязка CI evidence: run [44677729359](https://github.com/Good-Eli/fixlevelup/actions/runs/44677729359) относится к commit `1165f0d950984c2555e61aceef681640ff0e075d`; предыдущий run `44675339571` — к `b42e0ef`. Локальный commit `4e707d5`.
- **P01-12B.2:** владелец подтвердил ID-based GitHub noreply и проверки future Author/Committer; F07 переведён в PASS. Сохранение старой публичной экспозиции metadata принято без переписывания истории. Локальный commit `275ec85`.
- **P01-12C — подготовлено к приёмке:** по сообщению владельца, выполнен независимый read-only аудит, критических блокеров в проверенном техническом scope не обнаружено; P01 рекомендуется к приёмке с ограничениями. F06 остаётся PARTIAL: архивные проверки, artifact-level SBOM/notices и legal/distribution review обязательны до коммерческого распространения и production release, но не блокируют следующий этап на synthetic data. P02 требует отдельного разрешения владельца. Это не production readiness.

## 21.11.2026 — сверка статусов P01/P02 и документации

- Уточнено различие между завершённой реализацией подэтапов, итоговой приёмкой владельца и production/live readiness. P01 принят владельцем как технический closeout с ограничениями: F01–F05/F07 PASS, F06 PARTIAL. P02-01—P02-06 реализованы и закоммичены; P02 принят владельцем в согласованных границах.
- В ROADMAP сведены все оговорки P01/P02: F06 release gates; synthetic-only backup/restore; сохранённая историческая Git metadata; TTY gate bootstrap/recovery; отсутствие первичной Telegram-привязки и выпуска web credential; CITY scope; отсутствие pagination и customer request grants; отсутствие live Telegram E2E, доверенной HTTPS reverse proxy и согласования обработки реальных ПД.
- Зафиксирована операционная граница cutover migration 009: старый бинарник после отзыва legacy grants не является допустимым rollback target. Перед применением нужны остановка старых writers и проверяемый backup/restore plan.
- Уточнены README и SUBTASKS: snapshot P01 0ffc7c2, кодовый snapshot P02 8f0b204, последующий документационный closeout 5c8205f; CI run 44815347477 относится к 8f0b204, а не к docs-only closeout.
- Эта редакция документации не меняет код, миграции, runtime-конфигурацию, БД или CI. Она фиксирует уже состоявшуюся приёмку P01/P02 в ограниченных границах; live/legal gates остаются открытыми. На момент этой сверки P03 ещё не был открыт; он открыт позже отдельным поручением владельца — см. разделы P03-01 и P03-02 выше.
