# P08B — live и release-приёмка клиентских путей: спецификация (`D115–D120`, `D123`, `Q24`)

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код и живые прогоны P08B не начаты; 0 новых миграций БД).** Спецификация определяет правила сквозной живой проверки и релизного допуска публичных клиентских путей от сайта и активных российских каналов до CRM и рабочего PWA менеджера поверх завершённого `P08A`, ядра `P07`, `P06`, `STAFF-PWA-CORE` (`045`), `P04-EXT` (`046`) и `P09A`.

[Журнал аудита P08](P08-AUDIT.md) · [План P08](P08-PLAN.md) · [Спецификация P08A](P08A-SPEC.md) · [Серверный контракт P08A](P08A-CONTRACT.md) · [UI-контракт P08A](P08A-UI-CONTRACT.md) · [Инженерный контракт P08B](P08B-CONTRACT.md) · [P07-MAX-LIVE-SPEC](P07-MAX-LIVE-SPEC.md) · [P07-ADM-UI-SPEC](P07-ADM-UI-SPEC.md)

---

## 1. Цель и строгие границы этапа P08B

Этап **`P08B`** переводит проект от инженерно проверенного в композиции `T` клиентского контура (`P08A`) к **доказанной живой эксплуатации на реальном staging / pre-release контуре** и управляемому допуску публичных модулей в релизную сборку **`R`**.

### 1.1. Что входит в P08B

1. **Сквозное живое доказательство клиентских путей:** проверка на реальном staging-контуре того, что **каждый** предлагаемый на сайте путь реально доходит до очереди CRM (`P06`) и мобильного места менеджера (`/staff/manager/preliminary` и `/crm/preliminary`), без моков, симуляторов и ложных тумблеров `A`, с живым получением разрешения `E` при привязке.
2. **Публикация реального проверенного контента:** заполнение реальных данных единственного стартового города (`SINGLE_CITY`), реквизитов оператора, выверенных юрдокументов (`POLICY` и `CONSENT_FORM` с `legal_review_ref`), реальных зон обслуживания, прайс-ориентиров (`D114`) и подтверждённых отзывов Авито.
3. **Удержание заморозки Telegram (`D115`):** `P07-TG` остаётся в `FROZEN / A-off`, отсутствует в публичном каталоге, а `POST /api/v1/auth/telegram-miniapp` закрыт (`TELEGRAM_AUTH_ENABLED=0` → `404`).
4. **Фиксация одного из двух допустимых профилей выпуска:** **`M-LIVE`** или **`Q24-CALLBACK-ONLY`**.
5. **Релизный гейт `R`, SEO и `152-ФЗ`:** перенос разрешённого публичного контура в `R` (`AppModule`, `tsconfig.build.json`, `build-release.mjs`), проверка `noindex` на staging/служебных маршрутах, HAR-аудит `152-ФЗ` и ручная UX-приёмка владельцем со скриншотами.

### 1.2. Что строго НЕ входит в P08B

1. **Миграции БД (`0` новых DDL):** `P08B` работает строго поверх применённой цепочки миграций `P08A` (включая `045`, `046`, `p08a_referral_intake`, `P09A` и `047` `P07-VK-ACTIVE` при публикации `VK`).
2. **Разморозка Telegram (`P07-TG`, `P09B-MTG`, `P10-TG`):** запрещена до отмены `D115`.
3. **Назначение мастеров и подтверждение визитов (`P09B`):** в `P08B` заявка доходит до **`CALLBACK_REQUIRED`** или **`MANAGER_REVIEW`** в CRM и очереди `А1.2` (`supportedActions: []`).
4. **Сметы (`P11`) и оплаты (`P12`):** проверяется только публичный ориентир цены `D114`.
5. **Выпуск реальных гарантийных талонов и выплата реферальных наград (`P13`):** в `P08B` проверяются только запись неизменяемого снимка `request_referral_attributions` на входе заявки и защищённый ответ `503 NOT_READY` без ПДн на `/client/warranty/[token]` (`D117`).
6. **Нагрузочное тестирование всей системы (`P14`).**

---

## 2. Два допустимых профиля выпуска (`M-LIVE` и `Q24-CALLBACK-ONLY`) и запрет ложной публикации

```mermaid
flowchart TD
  Start["Старт шлюза приёмки P08B"] --> Preflight["Preflight БД, контента, юрдокументов и D115 TG=A-off"]
  Preflight -->|"Ошибка БД/контента или TG активен"| Block["RELEASE BLOCKED: устранить замечания"]
  Preflight -->|"Preflight PASS"| CatalogCheck{"Сколько каналов VK/MAX опубликовано с A and B and C-tech and C-live and D?"}
  CatalogCheck -->|">= 1 активный российский мессенджер"| MLiveCheck["Проверить live-доставку, proof E и D115 TG=0"]
  MLiveCheck -->|"Все опубликованные каналы PASS"| ProfileMLive["Профиль M-LIVE: выпуск сайта, А1.2 и активных каналов в R"]
  MLiveCheck -->|"Сбой канала или нет proof E"| Block
  CatalogCheck -->|"0 опубликованных мессенджеров"| Q24Decision{"Есть решение владельца Q24 и рабочий CreateCallback + А1.2?"}
  Q24Decision -->|"Да, профиль зафиксирован явно"| Q24Check["Проверить items=[] + last-off guard + CreateCallback + А1.2"]
  Q24Check -->|"Звонок и А1.2 доходят до CRM/PWA"| ProfileQ24["Профиль Q24-CALLBACK-ONLY: звонковый выпуск"]
  Q24Check -->|"Сбой очереди"| Block
  Q24Decision -->|"Нет — аварийный отказ"| Block
```

### 2.1. Сравнение профилей `M-LIVE` и `Q24-CALLBACK-ONLY`

| Критерий | Профиль `M-LIVE` (основной) | Профиль `Q24-CALLBACK-ONLY` (звонковый) |
|---|---|---|
| **Условие допуска** | В `GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` опубликован **минимум 1** мессенджер (`VK` после закрытия `VK-L5 / Q22` + `P07-VK-ACTIVE` `047`, и/или `MAX` после закрытия `Q21` в `P07-MAX-LIVE`) | `0` готовых мессенджеров + **явное решение владельца** и зафиксированный профиль (`Q24`, `m6`, `FIXLEVELUP_RELEASE_PROFILE=CALLBACK_ONLY_Q24`) |
| **Зависимость каналов (`S3`)** | Условная: `MAX -> P08B` требуется только при публикации `MAX`; `VK -> P08B` — только при публикации `VK` | Адаптеры `src/channels/{telegram,vk,max}` не публикуются и в `R` не включаются |
| **Слои готовности `P07-ADM`** | Для каждого опубликованного канала одновременно выполнены `A-enabled ∧ B ∧ C-tech ∧ C-live ∧ D`, и на живом устройстве проверен `E` | Каталог возвращает `items: []`; `last-off guard` (`CHANNEL_LAST_OFFER_GUARD`) блокирует случайное снятие последнего канала в `no-call` |
| **Статус `TG` (`D115`)** | `offer_enabled = false` (`A-off`), `TELEGRAM_AUTH_ENABLED=0` (`404`), `src/channels/telegram` вне `R` | `offer_enabled = false` (`A-off`), `TELEGRAM_AUTH_ENABLED=0` (`404`), `src/channels/telegram` вне `R` |
| **Поверхность клиента** | Быстрый обратный звонок + подробная заявка с опубликованным мессенджером (`VK`/`MAX`) и бесплатным голосовым кодом (`А1.2` `0 ₽`) | Быстрый обратный звонок (`CreateCallback`) и подробная заявка с голосовым кодом менеджеру (`А1.2` `0 ₽`), без мёртвых кнопок мессенджеров |

### 2.2. Категорический запрет анти-паттернов (`ROADMAP.md:421`)

1. **Тумблер `A` вместо готовности:** запрещено выдавать включённый в админке тумблер `offer_enabled = true` за готовность канала без зелёных `B + C-tech + C-live + D` и живого `E`.
2. **Пустой `no-call` релиз:** запрещено выпускать режим «без звонков» при `0` реально работающих мессенджеров или с нерабочими кнопками.
3. **Тихая подмена на звонок (`N07`):** отказ или протухание канала никогда не переключают заявку на телефонный обзвон без явного согласия клиента (`DO_NOT_CALL` неприкосновенен).
4. **Авто-переход в `Q24`:** падение канала или случайный `A-off` не включают `Q24-CALLBACK-ONLY` автоматически.

---

## 3. Сквозные живые сценарии клиентских путей (Сайт, ВК, MAX, А1.2, Сервисная книжка, Рефералка)

### 3.1. Путь A: Быстрый обратный звонок (`CreateCallback` → `CALLBACK_REQUIRED`)

Клиент на мобильном устройстве отправляет форму обратного звонка с согласием `REQUEST_PROCESSING` и разрешением на звонок (`REQUEST_SERVICE_CALL`). Сайт вызывает `CreateCallback` через живую `F`-сессию. Итог в CRM: заявка в статусе **`CALLBACK_REQUIRED`**, `callAllowed: true` (`phone_permission_events` = `GIVEN`), в `request_intake_provenance` записан выбранный `CALLBACK_INTERVAL` города, карточка видна в `/crm/requests` и счётчике `callbackRequired`.

### 3.2. Путь B: Подробная заявка + бесплатный голосовой код `0 ₽` (`А1.2`)

1. Клиент заполняет подробную форму `D114` и выбирает подтверждение звонком менеджеру (`0 ₽`). Сайт вызывает `CreatePreliminary` (`POST /api/v1/public/preliminary-intakes` без открытых ПДн в списке очереди) и открывает **`/client/verify-phone`** с коротким кодом.
2. Менеджер получает `Web Push` без ПДн, видит обращение в `/crm/preliminary` и `/staff/manager/preliminary`.
3. Клиент звонит в диспетчерскую и называет код; менеджер сверяет АОН и через `redeemPreliminary` конвертирует обращение (`preliminary` → `CONSUMED`) в **`Request`** со стартовым статусом **`NEW`** (`version = 1`, `request_contact_attestations = 'MANAGER_ENTERED_UNVERIFIED'` по [`preliminary.ts:1270,1385`](../apps/api/src/requests/intake/preliminary.ts#L1270)), а экран `/client/verify-phone` отображает подтверждение; дальнейший перевод в `MANAGER_CONFIRMED_CALLBACK` и `MANAGER_REVIEW` выполняется штатными командами CRM (`ConfirmPhoneCallback` / `StartReview`).

### 3.3. Путь C: Подробная no-call заявка через ВКонтакте (`VK` в `M-LIVE`)

При опубликованном `VK` (`VK-L5 / Q22` и `P07-VK-ACTIVE` `047` закрыты): клиент выбирает `VK` (`CreateRepair` → `WAITING_CHANNEL_LINK`), переходит в ВК / VK Mini App (`/vk/request`), подтверждает `VKWebAppGetPhoneNumber` и `VKWebAppAllowMessagesFromGroup` (`CLAIM`), затем в исходном браузере подтверждает маску номера (`CONFIRM` → `CompleteChannelLink`). Заявка переходит в **`MANAGER_REVIEW`** с `callAllowed: false` (`DO_NOT_CALL`), `bindingState = 'ACTIVE'`, `consentState = 'GIVEN'`, а в чат ВК приходит карточка уведомления (`D111`, `format_data` UTF-16).

### 3.4. Путь D: Подробная no-call заявка через MAX (`MAX` в `M-LIVE`)

При опубликованном `MAX` (`Q21` закрыт, сертификаты НУЦ Минцифры РФ доверены): клиент выбирает `MAX` (`CreateRepair` → `WAITING_CHANNEL_LINK`), в живом клиенте MAX / шторке отправляет `request_contact` (`MAX_BOT_CONTACT` или `MAX_MINIAPP_CONTACT`) и согласие `E` (включая `CROSS_CHANNEL_IDENTITY` в ветви B), затем подтверждает маску номера в браузере (`CONFIRM`). Заявка доходит до **`MANAGER_REVIEW`** с `callAllowed: false` и карточкой `FormattedText` в чате MAX.

### 3.5. Путь E: Негативные и граничные живые проверки

- **`Snapshot after admin-off` (`N05`/`N09`):** отключение `A-off` после выбора/создания заявки убирает канал из новых `GET /public/customer-channels`, но позволяет завершить уже выданную привязку при живых `B–D` и `E`.
- **Отсутствие `Start` / `message_deny` (`M02`):** заявка остаётся в `WAITING_CHANNEL_LINK`, в БД ноль ложных грантов `E` и ноль unsolicited-сообщений.
- **Устаревший `optionVersionId` (`N06`/`N07`):** возвращается `409`, фронт обновляет список каналов без тихой подмены провайдера и без дубликата заявки.
- **Фото с EXIF-геометкой (`4`):** EXIF очищается, файл становится `READY` и доступен менеджеру (чужому доступ запрещён — `25`).
- **Адрес вне зоны (`5`) и отсутствие окон (`6`):** до согласия на полный адрес `POST /api/v1/public/coverage/check` по `districtId` возвращает `outcome: 'AREA_REVIEW_REQUIRED'` с подсказками `hints`, а после `CreateRepair` в `foundation.request_coverage_assessments` проверяются реальные значения схемы (`outcome IN ('IN_ZONE', 'OUTSIDE', 'REVIEW', 'EXCEPTION')` и `reason IN ('OVERLAP_REVIEW', 'OUTSIDE_REVIEW', 'OPERATOR_REVIEW')`); при занятом окне или отсутствии слотов форма отказывает в брони и переводит выбор слота в `manualPreference`.

### 3.6. Путь F: «Сервисная книжка» (`D116`), талон `503 NOT_READY` (`D117`) и рефералка (`D123`)

- **«Сервисная книжка» (`D116`):** на входе (`/`, `/request`) нет навязчивого баннера установки PWA; после подачи заявки клиент видит ненавязчивое предложение сохранить ярлык на экран Android/iOS.
- **Защищённый талон `/client/warranty/[token]` (`D117`):** валидный токен (`43–64` симв.) получает от `GET /api/v1/public/warranty-cards/:token` ответ **`503 NOT_READY`** с заголовками `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow, noarchive` без ПДн.
- **Реферальный вход `?ref=` (`D123`):** переход по `?ref=` или ввод промокода записывает при отправке заявки неизменяемый снимок текущей политики в `foundation.request_referral_attributions` (`snapshot_sha256`, запрет самоприглашения).

---

## 4. Контентная, юридическая, SEO и 152-ФЗ приёмка

### 4.1. Реальный контент города, юрдокументы и отзывы Авито

Перед допуском проверяется отсутствие заглушек (`Lorem ipsum`, синтетические телефоны `+7000...`, маркеры `SYNTHETIC`/`TEST_ONLY`):
- в `business_settings_versions` заполнены реальные `operator_name`, `operator_registration_id`, `operator_address`, `legal_review_ref`;
- единственный город в `service_cities` имеет `lifecycle = 'ACTIVE'` (`id = primary_city_id`), актуальные `public_contact` и `office_hours`;
- опубликованы выверенные `POLICY` и `CONSENT_FORM` (`REQUEST_PROCESSING`, и `CROSS_CHANNEL_IDENTITY` при `M-LIVE`) с `reviewed_by`;
- заполнены реальные зоны `service_areas`, прайс-ориентиры `public_price_estimates`, все 10 секций `content_blocks` и подтверждённые отзывы Авито `external_reviews` / `external_review_revisions`.

### 4.2. Разделение SEO и индексации

- **Staging / CI (`FIXLEVELUP_PUBLIC_INDEXING_ENABLED=0`):** весь сайт отдаёт `X-Robots-Tag: noindex, nofollow, noarchive`, `GET /robots.txt` возвращает `Disallow: /`.
- **Production (`FIXLEVELUP_PUBLIC_INDEXING_ENABLED=1`, только после подписания `P08B`):** индексируются строго `/`, `/request`, `/legal/policy`, `/legal/consent` (`sitemap.xml`, `LocalBusiness` JSON-LD без ПДн); маршруты `/crm/*`, `/staff/*`, `/client/*`, `/channels`, `/offline`, `/api/*` **всегда** отдают `X-Robots-Tag: noindex, nofollow, noarchive` и закрыты в `robots.txt`.

### 4.3. Сетевая чистота `152-ФЗ` (HAR-аудит)

При полном прохождении форм и страниц в реальном браузере записывается HAR-лог: **100% запросов** идут только на собственный российский `webPublicOrigin` (допустим лишь явный клик-переход клиента в `VK` или `MAX` при привязке). В сети отсутствуют внешние шрифты, трекеры, CDN, а в URL/query/консоли нет ПДн и токенов.

---

## 5. Этапы проведения P08B, матрица приёмки и артефакты сдачи

| Подэтап | Содержание работ | Выходной артефакт |
|---|---|---|
| **`P08B-01`** | Запуск read-only префлайта `apps/api/src/public-site/release-preflight.ts`, проверка реального контента, юрдокументов, заморозки `TG` (`D115`) и фиксация профиля (`M-LIVE` / `Q24`) | Машинный отчёт `release-preflight` (`PASS`, 0 секретов/ПДн) |
| **`P08B-02`** | Живые прогоны путей `A–F` по проверяемым ID сценариев `1, 2, 3, 4, 5, 6, M02, N04, N05, N06, N07, N08, N09` и вложенным гео-проверкам `G01–G07` (плюс `D116`, `D117`, `D123`; **`N08`** проверяет права RBAC и конкурентную публикацию каталога в `P07-ADM` по `ROADMAP.md:590`, тогда как защита `last-off guard` / `CHANNEL_LAST_OFFER_GUARD` для `Q24` проверяется по правилу **`m6`** из `ROADMAP.md:372`), первичный HAR-аудит `152-ФЗ`, проверка `noindex` на staging и ручное UX-одобрение владельца со скриншотами (`360px`/`390px`/`1440px`) на pre-release стенде до промоушена в `R` | Протокол матрицы (`1, 2, 3, 4, 5, 6, M02, N04, N05, N06, N07, N08, N09`, `G01–G07`, правило `m6` для `Q24`), первичный HAR `152-ФЗ`, скриншоты `360px`/`390px`/`1440px`, UX-одобрение владельца |
| **`P08B-03`** | Контролируемый промоушен в релизную композицию `R` (`tsconfig.build.json`, `build-release.mjs`, `AppModule`, обновлённые `p05-release-composition.test.ts`, `p07-adapter-logs.test.ts`, `p07-not-ready-http.test.ts`, `p07-max-live-q18-gates.test.ts` с постоянным исключением `src/channels/telegram`), включение `FIXLEVELUP_PUBLIC_INDEXING_ENABLED=1` на production-домене, финальная контрольная проверка SEO/`noindex` заголовков и HAR `152-ФЗ` на релизной сборке и запись пакета доказательств в [`docs/SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md) | Чистая сборка `R`, зелёные тесты (`0` пропусков), финальный чек SEO/`noindex` и HAR на релизной сборке, запись в [`docs/SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md) |

### 5.1. Критерии сдачи этапа

Этап `P08B` считается принятым только при одновременном выполнении: (1) машинный preflight `PASS`; (2) каждый доступный на витрине путь подтверждён вживую до CRM/PWA; (3) `TG` заморожен (`D115`) и отсутствует в `R`; (4) HAR-аудит `152-ФЗ` и правила `noindex` пройдены без отклонений; (5) владелец письменно принял скриншоты UX и пакет доказательств в [`docs/SUBTASKS-EVIDENCE.md`](SUBTASKS-EVIDENCE.md).
