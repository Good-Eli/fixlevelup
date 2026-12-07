# Дорожная карта реализации и критерии приёмки

Для проектирования P07 действуют [сценарии](P07-SCENARIOS.md) и [матрица совместимости](P07-AUDIT.md). [Карта спецификаций](P07-capability-map.md) и [план реализации](P07-PLAN.md) задают порядок от серверных операций до CRM, клиентских представлений и адаптеров. Каждый канал проходит собственную live-приёмку.

**Бизнес-дорожная карта R3.2 от 19.11.2026 сохранена.** Этапы **P01–P06** приняты владельцем в согласованном synthetic scope / изолированной композиции `T` (подробная хронология, SHA, номера CI runs и evidence — в [SUBTASKS-EVIDENCE](SUBTASKS-EVIDENCE.md) и профильных `P0*-AUDIT.md` / `P0*-EVIDENCE.md`; навигатор по всем документам — в [INDEX](INDEX.md)). Release composition `R` не регистрирует маршруты P05/P06/P07; рабочая БД не мигрировалась, реальных ПД нет. Критерии P01 — [Preflight P01](P01-PREFLIGHT.md); решения доступа, канальный контракт и AS-MAX-01 — [DECISIONS §20–§21](DECISIONS.md#20-решения-владельца-r32); исходники — [ТЗ](../info/ТЗ.md), [архитектура](ARCHITECTURE.md), [БД](DATABASE.md), [API](API.md).

**Обновление 07.12.2026 — P07.** P07-01a/b/c, P07-02a/b и P07-03a/b (PR #6 `17737f8` + remediation) приняты и закоммичены в изолированной композиции T. **04.12.2026 владелец принял реализацию срезов `P07-04a/b/c`** (миграции `036`–`037`, [аудит P07-04](P07-04-AUDIT.md#10-приёмка-реализации-p07-04-04a--04b--04c--04122026)), **`P07-05a/b`** (миграции `038`–`039`, [аудит P07-05](P07-05-AUDIT.md#16-приёмка-реализации-p07-05-05a--05b--04122026)) и **`P07-06a/b/c`** (миграции `040`–`042`, P07-ADM/CRM/клиентские представления, [аудит P07-06](P07-06-AUDIT.md)) в изолированной композиции `T` (коммит `618d1e3` по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)); **06.12.2026 владелец принял документацию и реализацию `P07-STORE` (`043`) и `P07-ADAPTER-CORE` (`044`)** (код — `6034f05`; [аудит P07-STORE](P07-STORE-AUDIT.md), [аудит каналов](P07-CHANNELS-AUDIT.md)), **ядро `P07` закрыто (16 из 16 срезов, `100%`)**; **07.12.2026 владелец принял в изолированной композиции `T` реализацию `P07-ADM-UI`, Среза 1 `P07-VK` (`D105` + `04c` `/vk/files`), кода раннеров `P07-MAX-LIVE`** ([аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low)) и **Среза 1 `P07-MAX` (`AS-MAX-01`)** ([аудит каналов §20](P07-CHANNELS-AUDIT.md#20-трёхраундовый-аудит-реализации-кода-p07-max-срез-1-07122026--pass-0-critical-0-high-0-medium-0-low), [evidence](SUBTASKS-EVIDENCE.md#acceptance-p07-max), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)). Живые прогоны `P07-MAX-LIVE`, код Среза 2 `P07-VK-ACTIVE` (`047`) и `P07-MINIAPP-UI` не начаты, `P07-TG` заморожен (`D115`), release composition `R` их не включает. Подробный статус: [P07-PLAN](P07-PLAN.md), [SUBTASKS](SUBTASKS.md), [SUBTASKS-EVIDENCE](SUBTASKS-EVIDENCE.md).

**Владелец принял реализацию `STAFF-PWA-CORE` (`045`) и `P04-EXT` (`046`) 07.12.2026 в изолированном контуре. Изменения находятся в рабочем дереве.** [Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

## 0. Реальный статус реализации и приёмки P01–P06 на 28.11.2026
| Этап | Реализация | Приёмка владельцем | Что означает статус |
|---|---|---|---|
| P01 | Технический scope реализован; F01–F05 и F07 — PASS, F06 — PARTIAL | **Принят владельцем с ограничениями** как технический closeout | Можно продолжать отдельно разрешённую разработку на synthetic data. F06 остаётся обязательным gate до коммерческого распространения/production |
| P02 | P02-01—P02-06 реализованы и закоммичены; кодовый snapshot P02 — 8f0b204 | **Принят владельцем в согласованных границах** | Готов scoped staff-auth/RBAC implementation; не готов к реальному Telegram-входу и production эксплуатации до закрытия перечисленных gates |
| P03 | P03-01 (город и версии), P03-02 (зоны, покрытие, членство) и P03-03 (настройки, справочники, согласия) реализованы и зафиксированы (`3677960`, `56d3545`, `9116812`); в P03-04 приняты срезы A (`7d92122`), B1+B2 (`e44fae8`) и C/D/E (`dd87cb4`); P03-05 — synthetic staff HTTP/CRM ([контракт и статус](P03-05-CONTRACT.md)), Gate 1 PASS, E927/927/browser150/150/HTTPS1/1, окончательный Astra Gate 2 — PASS, отдельный полный аудит Astra P03-01…P03-05 — PASS, E933/933, опубликован в `7799b86` | **P03-01…P03-05 приняты владельцем (100%, 5 из 5)**; P03-05 принят 22.11.2026 в synthetic scope | Для существующих сущностей P03 есть закрытые staff-формы; P03-04 остаётся внутренним: нет файловых HTTP, клиентского F/intake, публичного выбора города, real PII или production |
| P04 | P04-01…P04-04 реализованы и закоммичены: `d04758c`, `2a29c79`, `39d1c72`, `30079d3`; межсрезовые исправления `7a60d4c` | **Принят владельцем (100%, 4 из 4)**; итоговый [FULL ASTRA P04](P04-AUDIT.md) — PASS 22.11.2026 | Закрытое управление каталогом, ценами, правилами и диапазонами на synthetic данных, воспроизводимый расчёт и CRM-раздел. Реальный прайс не импортируется, Q06/Q09/Q10 открыты, production/live не разрешены |
| P05 | P05-01…P05-04 реализованы и приняты владельцем (4/4) в synthetic scope; migrations 022–024; callback/repair/manual, READY attachments и staff bridge; early commands, bounded reads и wire | **Owner acceptance 27.11.2026; exact candidate Gate `ef290da`, run 46122855702 — 13/13 + freeze, CITY 432/432** | Технические доказательства относятся к exact SHA и composition T. Release R не содержит P05 routes; нет production migration, live PII, live channel delivery или deployment |
| P06 | P06-01…04 реализованы и приняты владельцем в исходных SHA; follow-up DB-boundary, bounded scan, PII/decrypt recheck и строгий Gate включены в кандидат `ef290da` | **Owner acceptance P06 4/4 + historical ASTRA PASS P06; follow-up technical Gate PASS run 46122855702** | 149/149 unit/client, 133/133 server gap, 11/11 accepted server scenarios и browser proof. Только T: нет P06 routes в R, рабочая БД не мигрировалась. Full DB dump + external managed comment-slot restore, decoder fix и visual/accessibility review остаются открытыми |

**Три разных статуса нельзя смешивать:** (1) реализация подэтапа; (2) reviewer/owner acceptance; (3) production/live readiness. P05-01…P05-04 реализованы и приняты владельцем; exact-head CI и candidate freeze выполнены на `0d7f60d` (run 45953489126, 8/8), включая оба real attachment HTTP engine cases. P06-01…P06-04 реализованы, каждый подэтап принят после адресного PASS, полный статический аудит P06 — ASTRA PASS P06. Release R намеренно не содержит ни P05, ни P06-маршрутов; production/legal/operational gates из §5 остаются отдельными.

### Обязательные оговорки P01

- F06 остаётся **PARTIAL**: точная инспекция архива @visx/vendor@4.0.0-alpha.0; архивная проверка Lightning CSS platform variants; artifact-level SBOM/notices для Sharp/libvips; legal/distribution review. Закрыть до коммерческого распространения и production release.
- Synthetic backup/restore — локальный drill на синтетических данных, не production backup, off-host durability, PITR, encryption policy или измерение RPO/RTO.
- F07 — **PASS** по решению владельца: ID-based noreply для будущих коммитов; прежняя публичная Author/Committer metadata осознанно сохраняется, история не переписывается.
- Remote CI run 44815347477 относится к 8f0b204, не к последующему docs commit 5c8205f; он не является production certification. P01-specific evidence run 44677729359 относится к 1165f0d.

### Обязательные оговорки P02

- P02-05 реализует только проверку Telegram initData и обмен на сессию по **заранее существующей активной** staff_telegram_links; первичная привязка (invitation/challenge/intended-employee proof) отсутствует. До её появления реальный Telegram-вход не использовать.
- Нет штатного инструмента выпуска web credential новому сотруднику. Мастер не получает web-пароль — это правило модели, не дефект.
- В P02 `CITY` был зарезервирован, но не выдавался. В P03-02 он выдаётся только для пяти географических операций и только вместе с административным назначением сотрудника в город ресурса — см. оговорки P03 ниже.
- Bootstrap/recovery не прошли ручную проверку в настоящем TTY; она обязательна до первого реального использования CLI.
- Cutover migration 009 не имеет безопасного rollback к старому бинарнику: до применения остановить старые writers и проверить backup/restore plan.
- Нет live Telegram E2E, доверенной HTTPS reverse-proxy конфигурации и согласованной обработки реальных ПД. Это отдельные live/production gates, не доказанные синтетическими тестами.
- Нет cursor pagination; customer request grants не входят в P02 и остаются за P05/P07-core.

### Обязательные оговорки P03

- P03-01…03 дали административную географию и внутренние порты, но не staff-формы настройки или intake. P03-05 добавляет закрытые staff-формы и HTTP для существующих сущностей; нет клиентских F/intake и согласий, публичного selector, файловых HTTP, external reviews/privacy cases или production.
- Реальные значения города (название, IANA timezone, публичные контакты, часы, покрытие Q25) вводятся владельцем отдельно через будущие согласованные настройки; резервного города из браузера, ENV или первой строки нет.
- `CITY` выдаётся только вместе с административным назначением сотрудника в город ресурса; рабочие допуски мастера не заменяют это назначение.
- Миграции `010`–`012` не разворачивались в рабочей БД; внешний CI и production не проверялись на этих коммитах.
- Автоматического перехода нет: прежние остановки после P03-02 и P03-04 относились к своим решениям. Отдельное прямое поручение открыло P03-05 с двумя аудитами Astra; рабочая миграция, реальные grants и следующий этап этим не разрешены.

### Обязательные оговорки P04

- P04 открыт прямым поручением владельца 22.11.2026 и **не** является следствием приёмки P03. [План](P04-PLAN.md) прошёл Gate 0 PASS `GPT-6.2 Astra`; это допуск к реализации, а не приёмка подэтапов.
- Каждый подэтап принят отдельным явным PASS Astra по реализованному срезу; итоговый [FULL ASTRA P04](P04-AUDIT.md) — PASS 22.11.2026 на исправленном снимке (`7a60d4c`). Принятые коммиты не переписаны.
- Реальный [прайс](../info/Прайс.txt) не читается и не импортируется; дубли, диапазоны и отсутствующие цены владелец разбирает отдельно. Доменных сидов (категории, бренды, модели, работы, цены, правила) нет.
- Q06/Q09/Q10 остаются открытыми: валюта и налоги, дробность, округление, процентные базы, лимиты, обязательность выезда и диагностики, выбор тарифного момента проверяются только на явных synthetic настройках.
- Нет заявок, F-сессий, планирования, Quote/accepted agreement, оплаты, adjust-approval и ролей клиента: заявки и F-сессии — P05, планирование — P09, сметы — P11. Публичные проекции выключены.

### Актуальные границы P05

- P05-01 ([контракт](P05-01-CONTRACT.md)) принят владельцем исторически и зафиксирован в `f2caab05`; P05-02 использует S2 / migration `023`; P05-03/P05-04 реализуют intake, commands и typed wire на S3 / migration `024`. Migrations `001…021` сохранены; migrations 023/024 подтверждаются fresh/populated upgrade/replay/drift на disposable PostgreSQL.
- P05-02, P05-03 и P05-04 реализованы и приняты владельцем 27.11.2026; ChatGPT PASS — FULL P05 признан эквивалентом Astra PASS. Точный Gate 45953489126 — 8/8 на `0d7f60d…`; эта документационная редакция требует нового exact-head CI/freeze перед fast-forward. Контракты: [P05-03](P05-03-CONTRACT.md), [P05-04](P05-04-CONTRACT.md), [P05 evidence](P05-EVIDENCE.md).
- F и staff HTTP surfaces, `FormSessionController` и `RequestIntakeController` существуют только в isolated test composition T. [Release composition proof](../apps/api/tests/p05-release-composition.test.ts) подтверждает, что обычный `AppModule` R не регистрирует P05 controllers и не публикует P05 routes.
- 023/024 не применялись к рабочей/dev БД. Нет production migration/deploy, real PII, live manager/channel delivery, публичного сайта/файлового transport или готовности к коммерческому сбору данных.

### Актуальные границы P06

- P06 закрыт: P06-01 реестр (`c6ff390`), P06-02 карточка/история/комментарии (`e2389e4`), P06-03 поиск (`a717fe4`), P06-04 дашборд (`affa0ce`). Каждый подэтап — адресный PASS, полный статический аудит P06 — ASTRA PASS P06. План и доказательства — [P06-PLAN](P06-PLAN.md).
- `GET /api/v1/requests`, `/requests/filters`, `/requests/search`, `/requests/{id}/card` и `/crm/dashboard` существуют только в изолированной композиции T; release R их не регистрирует. Это проверяется отдельным тестом границы R/T, а не только составом модулей.
- В реестр попадают только заявки с неотозванным исходным согласием формы или действующим основанием ручного ввода; отзыв во время чтения даёт `503 NOT_READY`, а не частичную страницу. Курсор привязан к версии города и фильтрам.
- Поиск работает по точному совпадению: номер, нормализованное имя, полный международный телефон. Частичные совпадения, поиск по адресу и по тексту не реализованы. Телефон ищется только при текущем способе связи PHONE и действующем разрешении на звонок.
- Индекс поиска хранит HMAC-токены отдельным ключом с доменом среды, города и поля; ротация переключает поколение атомарно, старый экземпляр отклоняет поиск. Исходные ячейки, резервные копии и полное обезличивание остаются за P13P.
- Дашборд честно помечает `not_ready` показатели, зависящие от назначений, визитов, смет, отчётов и доступности мастеров (P09/P11/P12); они не подменяются нулём.
- Отдельный индекс под реестр не добавлялся: на 106 синтетических заявках `EXPLAIN ANALYZE` дал 2,843 мс без авторизации и HTTP, сборка снимка дашборда и сверка версий — 3,835 и 2,986 мс. Это измерения конкретных наборов, а не обещание производительности на реальных данных.
- Рабочая БД не мигрировалась, реальных ПД нет, release R не содержит P06-маршрутов.

## 1. Состояние, границы и Definition of Done

К закрытию контура сотрудников P02 в репозитории существовали pnpm workspace и lockfile, технические API/worker/Web/Mini App foundations, зависимости, девять миграций (технический foundation audit/outbox и контур сотрудников P02) и dev PostgreSQL/Garage. Подтверждены локальные proofs, synthetic backup/restore и remote Linux CI; это не доменные миграции и не клиентский продукт. Четыре исходных материала сохранены в [info/](../info/). Подтверждены: самозанятость/резидентство РФ, 3 равноправных канала и управление ими через admin, defer всех MAX registration/verification/moderation/token, AS-MAX-01 для project+development **без повторного договорного исследования/вопросов**. Будущие несколько городов одной компании — v1 active1 без ручного selector, no tenants. WF-R2 и точные доменные DB/API/права остаются предложениями; эти решения не разрешают реализацию следующих этапов. Для каждого нового scope требуется разрешение владельца; вопрос только о MAX или Pricing не блокирует отдельно разрешённый Auth на синтетических данных. Полный выпуск всех трёх клиентских каналов без их live acceptance невозможен, partial pilot только по отдельному Q23.

Общий DoD любого подэтапа после разрешения: reviewed diff + Git commit с согласованным author, нет секретов/реальных ПД; schema changes только миграции с fresh/upgrade/drift tests; lint/typecheck/unit/integration/build/contract проверки фактически выполнены; read-only либо write поведение через реальный backend/БД (не mock в production); права/ownership/version/idempotency/PII redaction негативно проверены; event+audit+outbox транзакционны; API client/OpenAPI/README/CHANGELOG обновлены; evidence тестов/ограничений и ручной приёмки предъявлены. Синтетические fixtures и fakes разрешены в tests; доступ к реальным платформам никогда не имитируется отчётом «готово».

Глобальный gate только owner approval scope/стек/ответственность; модульные Q перечислены ниже; production — legal/platform/retention/операционные gates. Сроки и бюджет не придумываются, platform moderation/contract ожидание учитывается отдельно от engineering critical path.

## 2. Исправленные зависимости

```mermaid
flowchart LR
  P00[Архитектура и решения] --> P01[Foundation и CI]
  P00 --> UX[P00-UX Макеты и протоколы]
  P00 --> ACC[P00-ACCESS Документы и допущения: без регистрации]
  P01 --> P02[Auth и capabilities]
  P02 --> P03[Settings Legal Files]
  P03 --> P04[Catalog Pricing core]
  P04 --> P05[Requests Intake]
  P05 --> P06[CRM]
  P05 --> P07[Channels core]
  P07 -. FROZEN / A-off D115 .-> TG[P07-TG]
  P07 --> VK[P07-VK + VK Mini App]
  P07 --> MAX[P07-MAX Isolated adapter]
  P03 --> ADM[P07-ADM Настройки A–E]
  P07 --> ADM
  ACC -. D115 .-> TG
  ACC --> VK
  ACC --> MAX
  MAX --> MLIVE[P07-MAX-LIVE Позднее подключение и live acceptance]
  ADM -. только необходимые configuration/evidence компоненты, без MAX publication .-> MLIVE
  P04 --> A[P09A Availability]
  P05 --> A
  P06 --> B[P09B Dispatch]
  A --> B
  P05 --> P08A[P08A Сайт, PWA-книжка и формы: engineering]
  A --> P08A
  UX --> P08A
  P08A --> P08B[P08B Live и release приёмка сайта]
  RG{Release gate: >=1 опубликованный готовый messenger} --> P08B
  ADM -. готовность каталога требуется при release .-> RG
  TG -. заморожен D115 .-> P08B
  VK -. если VK публикуется .-> P08B
  MAX -. если MAX публикуется .-> P08B
  MLIVE -. actual readiness только при публикации MAX .-> P08B
  P02 --> P10[P10 Рабочее PWA мастера и сотрудников]
  B --> P10
  P02 --> MTG[P09B-MPWA Мобильное PWA менеджера]
  B --> MTG
  UX --> P10
  P04 --> QA[P11A Quote API и CRM]
  P05 --> QA
  P07 --> QA
  QA --> QB[P11B Единый клиентский UI + чаты VK/MAX смет]
  P10 --> QB
  VK --> QB
  MAX -. если MAX включён в live scope смет .-> QB
  MLIVE -. actual MAX live acceptance только для MAX scope .-> QB
  QB --> P12[Reports Payments]
  P12 --> P13[Close Revisit Guarantee Referral Analytics]
  P03 --> PRIV[P13P Retention и Privacy jobs]
  P13 --> P14[Security Load Restore]
  MLIVE -->|только полная live приёмка3 каналов| P14
  PRIV --> P14
  P08A --> P14
  P08B -. полный live release gate .-> P14
  P14 --> P15[Production и передача]
```

Edges отражают engineering dependencies; MLIVE→P14 относится **только к полной live приёмке всех3**, не к началу P14 offline/security checks. P07-MAX-LIVE не зависимость core/TG/VK/MAX isolated/P08A UI/P11B offline или P12/P13: их можно разработать и проверить изолированно после отдельного разрешения, не выдавая это за live MAX. P08A — engineering, P08B — отдельная live/release приёмка; QB(P11B) также различает engineering и опубликованный provider scope. Пунктир MAX→P08B/QB означает условную зависимость **лишь если MAX публикуется**, не блокировку сайта/TG/VK. `P07-ADM` не engineering prerequisite P08A: во время интеграции контракт каталога тестируется синтетическими fixtures, но в production только реальный core (no mocks). Для P08B no-call release требуется каталог и хотя бы один A-enabled∧B∧C-tech∧C-live∧D messenger; если нет ни одного — только честное unavailable поведение, не приёмка no-call. Q24 отдельно регулирует намеренный callback-only release. Регистрация/moderation/token MAX в P00 не требуется и сейчас явно отложена. P11A не ждёт Mini App; его UI интегрируется P11B. P09A выделен **в этап1** целиком (выдача честных окон до живого сайта), P09B — этап2/ранний согласованный подэтап. R1 смешение P08/P09 устранено. Audit/outbox/backup строятся с foundations, этап4 их проверяет, не добавляет впервые.

| Этап ТЗ | R3.2 + поворот от 06.12.2026 (`D115–D123`): ориентировочная группировка, учёт/приёмка по P-элементам |
|---|---|
| 0 | P00/UX/ACCESS: документы, решения/прототипы/evidence; **без миграций**, как прямо ограничил пользователь |
| 1 | P01–P08A/B, P07-ADM/P09A: Сайт + необязательное клиентское PWA «Сервисная книжка», VK (группа + VK Mini App), MAX и телефон; `P07-TG` заморожен (`FROZEN / A-off` по `D115`). Public/new intake только A-enabled∧actual B–D |
| 2 | P09B/P09B-MPWA/P10: реальное назначение/жизненный цикл и единое рабочее PWA для мастера, менеджера и админа (`STAFF_PWA`, `D119`), без Telegram-ботов и TG Mini App; предвизитная наценка `D121` |
| 3 | P11A/B/P12/P13: сметы с авто-округлёнными подпунктами и показательными скидками (`D121–D122`) → отчёты и оплаты → закрытие, Электронный гарантийный талон (`D120`) и двухрежимная реферальная программа (`D123`) |
| 4 | P13P/P14/P15: privacy исполнение (`152-ФЗ`, локализация в РФ), нагрузка/security/restore, platform live acceptance активных каналов, production handover |

Ничего из ТЗ не вырезано. Этапы0–4 — только ориентировочная группировка; учёт/приёмка по конкретным P-элементам, у каждого engineering/live/release outcome отдельно (m12), не один гигантский gate «этап1». Перенос по зависимостям и новые каналы явно требуют согласования. ВыборMAX недоступен в публичной форме до access gate, но это **не** завершение трёхканального требования.

## 3. Малые подэтапы с приёмкой

### P00 — утвердить архитектурный вариант

- **Результат/модули:** ADR13–19 и WF-R2, canonical ER/API, audit disposition46 строк, перечень открытых Q; только docs.
- **Зависимости:** Q01/Q04/Q05/Q17/Q19/Q23 в части базового scope; юридический ответственный Q13. Business prices не требуются для isolated CI approval.
- **Проверки:** walkthrough обычного/callback/no-call/двухстороннего bind, future cancel/late STOP, wait-parts return/PAUSED, decline/expire quote, closing debt/revisit; все transitions имеют actor/target/side effects.
- **Критерий:** owner принял/изменил каждый блокирующий вариант и явно разрешил конкретный следующий P; нет default price/contact/status, «обратно в работу» не остаётся кодом.
- **Риски:** принять подробную таблицу за утверждение; partial approval не означает release всех модулей.

### P00-UX — согласовать ключевые интерфейсы (до соответствующего UI)

- **Результат/модули:** прототипы7-step формы/раннего consent, 3 channel pairing+recovery/fallback, предложения окна/подтверждение/отмена/pending STOP, CRM dashboard/card/calendar, staff today/quote/report/availability.
- **Зависимости:** P00, реальный визуальный просмотр исходного референса доступным инструментом; не выдавать наличие изображений за UX-анализ.
- **Тесты:** mobile/keyboard/error walkthrough, разделение booking vs request cancellation, «не подтверждено» vs «запрос принят».
- **Критерий:** сохранён согласованный артефакт+дата/owner decision, UI не требует выдуманной информации/неизвестного SLA; P08A/P10 UI не стартуют без него; foundation P01 не требует макетов.
- **Риски:** pairing теряет браузер на переходе в мессенджер, клиент принимает чужой candidate, отмена непонятного scope.

### P00-ACCESS — технические контракты и принятое MAX допущение, без регистрации

- **Результат/модули:** технические API/ports, принятое AS-MAX-01, подтверждённые owner facts и отдельная поздняя connection checklist. Повторное исследование/запросы правовых разрешений MAX не выполняются и не ставятся prerequisite; только docs, не live connection.
- **Зависимости:** доступные официальные тексты/owner decisions. **Не требует** MAX profile/token/moderation/договора; все эти действия отложены на P07-MAX-LIVE. TG/VK live gates относятся к своим подключениям, не готовности общего ядра.
- **Проверки:** fact/assumption/external condition раздельно; requirements по binding/цели не обходятся форматом payload; current docs recheck до adapter contract implementation.
- **Критерий:** документированы constraints и deferred gates, isolated core/MAX adapter не ждут token; MAX real/send/public запрещены до actual conditions. Не называть допущение разрешением платформы.
- **Риски:** AS-MAX-01 не подтвердится или protocol изменится: изменить adapter/ADR, не снижать security/не обходить MAX.

### P01 — foundation, Git, CI, proof ограничений

- **Статус:** P01 принят владельцем как технический closeout с ограничениями; исторический [Preflight P01](P01-PREFLIGHT.md) сохраняет первоначальную рекомендацию на дату составления, а дополнение от 21.11.2026 фиксирует последующую приёмку. F01–F05 и F07 — PASS, F06 — PARTIAL. Его release gates не блокируют отдельно разрешённую работу на synthetic data, но должны быть закрыты до коммерческого распространения и production. Подробные статусы, evidence и оставшиеся действия — в preflight.
- **Результат/модули:** monorepo/pnpm12 workspace/TS6+ESLint10, API и worker entrypoints/health, dev PostgreSQL 18.7 и Garage 2.5.0 S3, технические migrations/audit/outbox и CI. Vitest/Supertest — основной тестовый контур, Playwright — отдельный browser smoke. Geo contract подтверждён documentary/synthetic FK proof **до domain migrations**; city CRM/settings/prices и реальные заявки не реализованы.
- **Фактические проверки:** frozen/offline install, lint/typecheck/build, real PostgreSQL fresh/upgrade/replay/drift, constraints/privileges, транзакционный audit/outbox и worker fencing; отдельно local synthetic DB+objects backup/restore и Linux signals/browser smoke. Актуальный remote [run 44677729359](https://github.com/Good-Eli/fixlevelup/actions/runs/44677729359) на `1165f0d950984c2555e61aceef681640ff0e075d`: четыре jobs success и опубликованы artifacts. CI подтверждает проверенный SHA, а не будущие изменения; synthetic drill не является production backup.
- **Оставшиеся release gates F06:** корневой [README](../README.md) подготовлен; технический license inventory и review 29 записей не являются юридическим одобрением. До коммерческого распространения и production необходимы инспекция точного архива `@visx/vendor@4.0.0-alpha.0` и архивов всех platform variants Lightning CSS, artifact-level SBOM/notices, включая native Sharp/libvips, и legal/distribution review фактических release artifacts и обязательств. См. [license review](THIRD_PARTY_LICENSE_REVIEW.md). Эти gates не блокируют отдельно разрешённую работу на synthetic data.
- **F07 и границы:** владелец подтвердил ID-based GitHub noreply и соответствующие настройки для будущих commits; исторический privacy residual осознанно принят, опубликованная история не переписывается, прежняя экспозиция сохраняется. Локальные commits после принятия подэтапа регулируются [AGENTS.md](../AGENTS.md); push, изменение identity/settings и истории — только по отдельному разрешению.
- **Риски:** успешный CI не доказывает production security, image vulnerability assessment, production restore/RPO/RTO или полную visual/a11y приёмку. При проблемах Engine, расширений или Prisma/SQL drift не ослаблять доказательства и не менять ORM молча.

### P02 — сотрудники, Auth и capabilities

**Контур сотрудников P02 реализован и принят владельцем в согласованных границах.** После web authentication, server authorization и Telegram exchange добавлен управляемый [RBAC сотрудников](RBAC.md) вместе с lifecycle и исправлением гонки последнего администратора: каталог permissions, роли, назначения, их API и раздел CRM `/crm/access`; миграция `009` выполняет cutover и отзывает прежние runtime-привилегии на `user_permissions`. Спецификация задаёт матрицу только для уже реализованных staff-операций; проектные доменные права §13 остаются открытыми. Решения о каналах и границы — [DECISIONS §21](DECISIONS.md#21-p02-01--модель-доступа-и-контракт-каналов). Для web-сессии владелец согласовал idle TTL 30 минут, абсолютный TTL 12 часов и атомарный renew с ротацией токена без продления абсолютного TTL; logout отзывает текущую сессию, смена пароля — остальные, recovery через auth_version — все. Принята защита от пяти неудач по идентификатору за 15 минут с дополнительным лимитом источника. Остальные части Q03/Q12 и proof привязки не закрыты. Контур **принят владельцем в согласованных границах**; приёмка не равна production readiness и сама по себе следующий этап не открывала — P03 открыт отдельным поручением.

| Подэтап | Граница и критерий приёмки | Зависимости и открытые решения |
|---|---|---|
| P02-01 — Contracts & Minimal Access Model | Только документы: принципы principal/authn/authz, разделение staff/customer, общий контракт и граница адаптеров, уровни проверок, план; owner facts отдельно от предложений. Нет кода/DDL/deps/подключений. | P01 foundation; Q03/Q12/Q17 фиксируются открытыми, а не решаются молчаливо. |
| P02-02 — учётные записи и bootstrap | Минимальная identity-модель и защищённый bootstrap A без default password и открытой регистрации; fresh/upgrade и ограничения на реальной test PostgreSQL. Мастеру автоматически не создаётся web credential. | Принят с отложенным gate: ручная проверка bootstrap/recovery в доступной человеку интерактивной консоли не выполнена и обязательна перед первым реальным использованием этих CLI в рабочей среде. Автоматизированные pseudo-TTY проверки её не заменяют. |
| P02-03 — веб-аутентификация M/A | Login/logout/renew/password/revoke для менеджера и администратора; тесты неверных credentials, brute force, cookie/CSRF, expiry/revoke и безопасных ошибок. | P02-02; web session TTL/rotation/recovery согласованы владельцем выше, прочие части Q12 остаются открыты. |
| P02-04 — общая серверная авторизация | Единый типизированный staff principal и проверки staff capability, scope/state/ownership, default deny; deny самоэскалации, 401/403/404/no IDOR, recheck при replay/write. Customer request grants в `P02` не входят. | P02-01/02; P02-03 даёт web principal. Матрица §13/делегирование требуют согласования; конкретные CITY grants/FK — после P03; customer grants — P05/P07-core с Q03/Q17. |
| P02-05 — Telegram-аутентификация мастера | Проверить raw initData и действующую заранее созданную staff link; выдать отзывную staff session. Unknown/inactive/forged/expired и запрещённый replay denied. Без автоматического web login. Первичная привязка Telegram к нужному сотруднику — вне этого объёма; один пересланный invite недостаточен, и без безопасного intended-employee proof реальный Telegram-вход не используется. | P02-02/04; текущие TTL обмена и политика exchange реализованы в P02, а согласованный staff proof относится к gate первого реального входа, а не к предварительному условию обмена по существующей связи; официальный алгоритм перепроверить. Offline tests без токена; реальный Mini App staging отдельно после доступов. Не клиентский TG-бот. |
| P02-06 — жизненный цикл/security-регрессия | Deactivate/revoke и смена прав действуют на доступные staff-входы и связи; history сохраняется, audit безопасен, matrix role×capability×scope×state и stale session/IDOR/CSRF проходят. Конкурентный revoke/write проверяет порядок фиксации и отсутствие write после уже зафиксированного revoke; in-flight внешняя отправка имеет отдельное ограничение. При добавлении manager bot в P09B-MTG повторить эти проверки для него. | P02-03/04/05; точные разрешения и Q12 на затрагиваемый scope. **Реализовано (`8f0b204`):** каталог permissions, роли, назначения и защищённые права; один порядок `pg_advisory_xact_lock` до строк субъекта/цели; защита последнего ADMIN и в API, и в БД; CRM `/crm/access`. Cutover `009` требует остановки писателей старой версии и проверяемого backup, `CITY` не выдаётся. |

**Состояние подэтапов P02 на 21.11.2026.** Все шесть закоммичены локально: `P02-01` — `a50bb04` (только документы), `P02-02` — `02766f6` (TTY gate открыт), `P02-03` — `7c56302`, `P02-04` — `0041698` и fail-fast `24944dc`, `P02-05` — `f1045e6` с hotfix-ами `6946a1b` и `d05b664`, `P02-06` — `8f0b204`. Контур в целом **принят владельцем в согласованных границах**: приёмка подэтапов не равна production readiness, живой Telegram E2E, доверенному HTTPS reverse proxy и согласованию обработки ПД.

**Границы, утверждённые владельцем 20.11.2026:** `P02-04` ограничен staff-авторизацией — типизированный staff principal, capability/scope/state/ownership и default deny для staff-операций; customer request grants в `P02` не входят и остаются за `P05`/`P07-core` вместе с Q03/Q17, где модель grant, его выдача и отзыв реализуются **до** первого защищённого клиентского действия. `P02-05` ограничен обменом проверенного `initData` по **заранее существующей** активной связи `staff_telegram_links`; поток первичной привязки Telegram к нужному сотруднику (invitation/challenge/intended-employee proof) отложен, но обязателен до первого реального использования Telegram-входа. Это уточнение границ не является live-приёмкой, security approval или разрешением `P03`.

Проверки на synthetic fixtures не являются live-подключением. Единственный серверный authorization mechanism различает staff capabilities и клиентские request grants, не превращая один вид прав в другой; в `P02` реализована только staff-часть. Пределы unit/contract, stub, real API и staging — DEC§21.

### P03 — settings/legal/files и типизированные справочники

**Историческая запись P03-01—03, 21.11.2026:** отдельным поручением владельца P03-01 реализован и принят на синтетической географии без реальных ПД; P03-02 также принят владельцем в рамках [согласованной матрицы доступа](P03-02-ACCESS.md). После этого владелец остановился на P03-02; затем прямым поручением 21.11.2026 начат P03-03 — внутренние типизированные порты и данные настроек компании, справочников, контента, юридических документов и событий согласия. Реализация и проверки P03-03 выполнены; после адресной доработки трёх замечаний независимого ревью владелец **принял** подэтап 21.11.2026 в 21:34 в synthetic внутреннем scope. Актуальное evidence — 13 миграций/121 CHECK, полный Vitest 622/622 в 48 файлах, 39 configuration + 36 legal случаев, typecheck/source-lint/build PASS; предыдущий прогон 610/610 в 48 файлах и 39 configuration + 24 legal случаев сохранён как исторический; Playwright не запускался — frontend не менялся. Принятый срез коммитится отдельным локальным коммитом, SHA не заявлен. P03 — 60% (3 из 5). Границы и интерфейсы — [P03-03-CONTRACT](P03-03-CONTRACT.md), решение — [DECISIONS §24](DECISIONS.md#24-p03-03--внутренние-порты-настроек-справочников-и-согласий). [План P03-01…P03-05 и критерии приёмки](SUBTASKS-EVIDENCE.md#p03--доказательства-состав-и-приёмки-по-подэтапам). Это не приёмка P02 целиком, не разрешение на production и не закрытие перечисленных ниже gates.

**Историческая запись P03-04 A/B (21–22.11.2026):** приняты срезы A (`7d92122`) и B1+B2 (`e44fae8`), причём Astra PASS по B1 предшествовал B2, а отдельный Astra PASS по B2 последовал после трёх адресных исправлений. Эти результаты относятся только к резервированию и карантину; [план](P03-04-PLAN.md) задаёт последующие границы.

**Границы P03-03, которые нельзя расширять молча:** подэтап не добавляет HTTP-маршрутов, capability, ролей и CRM-форм (это P03-05), не открывает intake/submit и выпуск F-сессии (P05) и не реализует файлы (P03-04). Q02 и Q13 остаются открытыми: TTL формы задаёт вызывающая политика без значения по умолчанию; сроки хранения не выдумываются — в настройках компании хранятся только `security/retention/upload/legal_review` policy refs как reviewed provenance, а не сами правила. Юридические документы, наоборот, хранят неизменяемый текст/body: synthetic-тесты создают документы со своим текстом для проверки версий и раздельных целей, реальные тексты утверждает владелец. `ADDRESS_COVERAGE` — зарезервированное слово словаря целей без live-включения: нет реального документа, seed и маршрута; synthetic-тест может вставить документ этой цели только для проверки раздельности целей.

**Текущий P03-04 C/D/E:** реализованы миграции `016`/`017`, внутренние F processing и READY access (только JPEG/PNG/WebP без анимации; PDF — карантин, видео не допускается), retention/hold, независимый ledger и copy-only restore; [актуальный статус P03-04 и evidence](P03-04CDE-CONTRACT.md#6-current-status-and-evidence). Полный Astra A→E — PASS (22.11.2026), E — 876/876 без пропусков; P03-04 принят владельцем в synthetic scope; C/D/E-коммит `dd87cb4`. Рабочая dev БД не мигрировалась. HTTP/DI, signed URL, staff grants, customer intake, production и реальные ПД вне scope; Q02/Q12/Q13/Q16 открыты.

**Текущий P03-05:** Astra Gate 1 PASS после шести исправлений плана; владелец явно выбрал A (18 личных GLOBAL-источников только исходному bootstrap-assignment). Staff management реализован в synthetic scope: города и зоны, company settings, пять справочников, FAQ/FACT/SEO, документы REQUEST_PROCESSING/MARKETING и безопасная готовность. Migration proof — 18 миграций / 188 CHECK, PASS. После первого source review Gate 2 четыре MUST исправлены и повторно сверены; E927/927, browser150/150 и HTTPS smoke1/1 пройдены; окончательный Astra Gate 2 — PASS. Владелец принял P03-05 22.11.2026; P03 — 100% принятых подэтапов. Отдельный полный аудит Astra P03-01…P03-05 — PASS; актуальный E933/933 и новый HTTPS1/1 пройдены ([отчёт](P03-AUDIT.md)). [Контракт и текущий статус](P03-05-CONTRACT.md).

- **Результат/модули:** Settings/Geography: service_cities/versions, existing service_areas+versions с city FK, optional administrative_districts+M:N FULL/PARTIAL coverage, technician city/zone membership структуры; одна реальная ACTIVE/primary city конфигурация v1. City local timezone/contacts/hours/content отделены от company legal/security. Также consent/ref entries/files/privacy как ранее. Без публичного city selector/мультигородской CRM.
- **Зависимости:** P02, Q02/Q12/Q13/Q16; stage synthetic only до legal gate.
- **Тесты:** consent version stale/purpose separate, unknown config blocks publish, wrong reference type, archived reference historical snapshot intact, MIME spoof/size/count/EXIF/scan timeout/unowned file, no public bucket, signed URL expiry/stream revoke.
- **Критерий:** отсутствие scanner ответа не делает READY; загрузка ПД только после consent/основания; DB+object backup documented; field-level encryption/blind index risk decision принят до P05.
- **Риски:** data в signed URL/log/EXIF, manual SQL settings, lost consent anchor до submit, retention key management.

### P04 — catalog, pricing core, CRM completeness

**Рабочий статус, 24.11.2026: P04 принят полностью — 4 из 4.** Этап открыт прямым
поручением владельца 22.11.2026 на изолированных synthetic данных; [план](P04-PLAN.md)
прошёл безусловный Gate 0 PASS `GPT-6.2 Astra` (high), затем каждый подэтап получил
свой PASS и адресный локальный коммит:

| Подэтап | Коммит | Что вошло |
|---|---|---|
| [P04-01](P04-01-CONTRACT.md) | `d04758c` | Typed каталог, справочники, mapping «симптом → работа», версии фиксированной цены города, отдельная проекция периода |
| [P04-02](P04-02-CONTRACT.md) | `2a29c79` | Городские правила, политика, диапазоны, точный `BigInt`-расчёт и воспроизводимый snapshot |
| [P04-03](P04-03-CONTRACT.md) | `39d1c72` | Закрытый staff API, права по городам, квитанции, ручные данные Авито, OpenAPI и typed client |
| [P04-04](P04-04-CONTRACT.md) | `30079d3` | CRM-раздел каталога и цен, полнота 14 групп, браузерные и HTTPS-проверки |

Итоговый [FULL ASTRA P04](P04-AUDIT.md) — **PASS 22.11.2026**; межсрезовые
исправления зафиксированы в `7a60d4c`, принятые коммиты не переписаны. Деньги —
`BIGINT` в минорных единицах, wire — каноническая десятичная строка; нулевая цена
только с явным основанием, отсутствие цены — `PRICE_NOT_CONFIGURED`, не ноль и не
цена другого города. Реальный прайс не импортируется; Q06/Q09/Q10 остаются
открытыми, production/live gates не закрываются приёмкой этапа.

**P05 открыт новым прямым поручением 23.11.2026** ([план](P05-PLAN.md) v0.4,
[контракты P05-01…04](P05-01-CONTRACT.md)): P05-01 **принят владельцем
исторически** и зафиксирован в `f2caab05`; migration `022` содержит модель и
admission fence. P05-02 (F session / consent / coverage; `023`), P05-03
(callback/repair/manual intake, READY attachment, staff bridge) и P05-04
(ранние commands, bounded reads, OpenAPI 3.1 и typed client; `024`) реализованы.
Финальный full-stage technical Gate ожидает corrected exact-head CI: предыдущий
зелёный run пропустил два attachment HTTP engine tests из-за отсутствовавших
opt-in flags. См. [актуальный evidence](P05-EVIDENCE.md) и
[контракты P05-03/04](P05-03-CONTRACT.md), (P05-04-CONTRACT.md).

- **Результат/модули:** shared catalog kinds+**city_id NOT NULL** в price/rule versions/public estimates, exclusion(city,item/rule,period), без неявного global fallback; money trace/header breakdown/rounding policy; Catalog/Pricing/Settings/CRM справочники.
- **Зависимости:** P03, Q06/Q09/Q10, реальный прайс нормализован владельцем (дубликат/диапазоны не автоматический fixed каталог).
- **Тесты:** integer property tests, percent bases/stack/night vs evening/express/min-max, unknown price≠zero, total/component/line consistency, effective period overlap, invalid kind fields/PART duration, archived prices/history.
- **Критерий:** все14 групп §9.6 (техника, симптомы, бренды, работы/цены, детали/цены, duration, ranges, travel/diagnostics, вечер/ночь, express, discounts/limits, зоны, FAQ/контакты, Avito) имеют конкретного CRM-владельца и edit/archive/publish contract; итог неотрицателен, rounding воспроизводим. Ни цены мастера, ни SQL-only управление.
- **Риски:** считать ranges exact, неверный тарифный момент/налоги, uniform item lifecycle. Неизвестные business values пустые, не demo defaults.

### P05 — Requests/Customers/Intake и утверждённый workflow

- **Результат/модули:** callback/full submit с обязательным city_id из trusted F/staff intake context (даже callback без адреса), city lifetime stable; historical city/zone/address/timezone snapshots+same-city current FKs, request_faults single source, idempotency receipts, F sessions per form, no-call3 provider waiting states, manual entry/coverage/policy; Requests/Customers/Legal/Files.
- **Зависимости:** P02–P04, approved WF-R2/Q02/Q03/Q04/Q16/Q17/Q19. Scheduling effects can be contract-tested before adapter.
- **Тесты:** callback без адреса/техники, ручной PHONE→NEW и messenger→waiting, repeat create after lost response, чужой form/file/snapshot denied, no merge по phone, consent ранний адрес/финальный submit, out-of-zone honest/manual.
- **Критерий:** свой TG waiting exact WAITING_TELEGRAM_LINK (test3), VK/MAX WAITING_CHANNEL_LINK, no dispatch без proof. m4: единственная read-only DB view/generated expression is_waiting_link объединяет оба кода; тесты очередей/filters/reminder/cleanup показывают одинаковую обработку, нет mutable boolean и отдельных TG-only predicates. Полная command×status matrix allow/deny; process states не зависят от delivery error.
- **Риски:** вечные customers от abandoned submit, source enum mismatch, raw PII в URL/search, неразрешённые status changes.

### P06 — CRM реестр, карточка и dashboard

**Рабочий статус, 27.11.2026: закрыт, 4 из 4 приняты.** Открыт отдельным
поручением владельца; подэтапы, правила и доказательства —
[P06-PLAN](P06-PLAN.md). Каждый подэтап прошёл отдельный адресный аудит
GPT-6.2-Astra, затем отдельный полный статический аудит P06 от базы `e7dbd61` —
**ASTRA PASS P06**. Владелец принял все четыре подэтапа 27.11.2026 в границах
изолированной композиции T.

| Подэтап | Состояние |
|---|---|
| **P06-01** — реестр, серверная модель фильтров, keyset-пагинация, экран `/crm/requests` | ✅ принят, `c6ff390` |
| **P06-02** — карточка, история, внутренние комментарии, защищённый показ контактов | ✅ принят, `e2389e4` |
| **P06-03** — поиск по номеру/имени/телефону с городским `customer.pii.read` и HMAC-индексом | ✅ принят, `a717fe4` |
| **P06-04** — дашборд и снимок реестра | ✅ принят, `affa0ce` |

Границы: маршруты P06 (`/requests`, `/requests/filters`, `/requests/search`,
`/requests/{id}/card`, `/crm/dashboard`) зарегистрированы только в изолированной
композиции T; release R их не содержит, что подтверждается отдельным тестом
границы R/T. Отдельный индекс под реестр не добавлялся: на 106 синтетических
заявках `EXPLAIN ANALYZE` дал 2,843 мс без авторизации и HTTP; сборка снимка
дашборда и сверка версий — 3,835 и 2,986 мс. Это измерения конкретных наборов.
Поиск работает по точному совпадению; частичные совпадения и поиск по адресу не
реализованы. Показатели дашборда, зависящие от назначений, визитов, смет и
доступности мастеров, помечены `not_ready` до P09/P11/P12 и не подменяются нулём.

**Follow-up hardening и закрытие пробелов тестирования (27.11.2026).** После
owner acceptance независимый аудит открыл ветку
`fix/p06-audit-findings-2026-11-27`: запись внутренних комментариев перенесена
в узкую DB-функцию с атомарным аудитом (прямой DML runtime запрещён), скан
реестра ограничен 512 кандидатами с отказом `503 NOT_READY` без частичной
страницы, staff session и основание перепроверяются перед расшифровкой. На
ветке `p06/gap-tests` (от `88eeaeb`) закрыты пробелы покрытия: 158 новых
тестов — 98 unit, 8 прямых SQL от `fixlevelup_runtime` (реальные grants и
триггеры, отказ самой СУБД, отсутствие частичной записи), 14 HTTPS (PII до
decrypt, RBAC-матрица, конкурентные idempotency keys, гонки поиска,
инвалидация снимка, неопределённый COMMIT) и 38 web-декодеров; плюс строгий
гейт `infra/ci/p06-results.mjs`, запрещающий пропуск opt-in-суитов. Job
`p06-acceptance` расширен до 16 шагов: lint, typecheck, сборки API/Web/Mini,
wire P03/P04/P05, unit-гейт, server-гейт внутри PostgreSQL 18.7 и живой
HTTPS-браузерный сценарий. Локальный прогон зелёный (11/11 принятых сценариев,
132/132 gap, 1/1 browser). Зафиксирован дефект F-2: отказ audit-записи
комментария классифицируется как 500 вместо 503 при сохранённых инвариантах
безопасности; ожидание не ослаблено. Статус — **verification pending** до
зелёного exact-SHA прогона Gate. Детали — [P06-PLAN §6](P06-PLAN.md).

- **Результат/модули:** protected registry/card/history/internal/staff comments/customer conversation, dashboard server DTO/asOf/definitionsVersion/filter links, search POST PII-safe; Web CRM/Requests/Analytics queries.
- **Зависимости:** P05, UX; scheduling-derived live availability до P09A возвращает честное unknown/not_ready, не нулевую выдуманную свободу; полная dashboard приёмка после P09A.
- **Тесты:** каждый счётчик dashboard равен соответствующему фильтру registry на одном snapshot, нормальный/empty/large synthetic dataset, cursor stability, internal comment isolation, pii capability redaction, no-call call task denied.
- **Критерий:** ТЗ§9.1 все server-derived groups, «свободен» имеет explicit asOf/service context из Scheduling, не client counts; все действия проходят backend rights.
- **Риски:** Next SSR cache между пользователями, N+1 counts, inconsistent snapshots.

### P07 — Channels core, templates, inbox/outbox и routing

**P02-01 уточнение:** P07-core и каждый из P07-TG/VK/MAX — конкретные engineering-подэтапы целевого scope, а не неопределённое будущее. Их разработка и synthetic mock/stub tests не требуют реальных аккаунтов/токенов; каждый real API test и live/staging acceptance проводится отдельно после получения доступов и разрешения. Детали общего контракта и границы тестов — [DECISIONS §21](DECISIONS.md#21-p02-01--модель-доступа-и-контракт-каналов). P07-core зависит от необходимых моделей P02/P03/P05 и решений Q17/Q18/Q20; адаптеры после стабильного core могут разрабатываться независимо. Полная проверка confirm/reschedule/cancel записи зависит от P09B, а не заменяется synthetic command fixtures.

- **Результат/модули:** accounts/endpoints/links/grants/preferences/permission epochs/challenges/action tokens, shared commands, inbox/fanout/deliveries/attempts/fenced jobs, versioned template allowlists DEC§16, routing/manager alerts; CustomerMessaging/Notifications/Legal.
- **Зависимости:** P05/P02/P03, Q17/Q18/Q20, platform-independent domain contracts; реальные providers подключаются отдельно ниже. TG/VK/MAX/регистрации не blocker foundationP01, не dependencies technical build proof.
- **Тесты:** dual proof/no forwarded-link auth, no duplicate account/endpoint grant, cross-channel competing actions one domain result, revoke vs pending send, re-route generation, wrong role/internal message, arbitrary payload denied; crash after external accepted before SENT допускает message duplicate но не booking/payment duplicate; stale worker lease fencing.
- **Критерий:** каждый §11 event→approved template/audience/allowlist, unknown variable rejected; manager routing works с2 recipients и без duty assignee (CRM queue), cleanup raw inbox retains dedupe/domain IDs, fallback только explicit scoped grant, PHONE не включается от failure.
- **Риски:** technical allow ошибочно равен consent, max best-effort dedupe объявлен exact, message accepted выдан за customer CONFIRM. No real functionality ready до adapter tests.
- **`P07-STORE` (принят владельцем 06.12.2026, миграция `043`, композиция `T`):** [спецификация](P07-STORE-SPEC.md) и [контракт](P07-STORE-CONTRACT.md) фиксируют по `D100–D103`, `D108–D109` независимое внеплощадочное S3-дублирование критических событий безопасности и удаления (`04a` `RevocationJournalPort`, `P03-04 D`, `04c`, миграция `043`), вкладку CRM «Настройки → Облачный журнал безопасности» и автоматический кумулятивный манифест `generations[1..G]` в бакетах Яндекс Облака при сохранении существующих рабочих хранилищ `B1/P05/04c`, БД, бэкапов и `PayloadKeySlots`.
- **`P07-ADAPTER-CORE` (принят владельцем 06.12.2026, `D108`, миграция `044`, композиция `T`):** выделенный базовый срез ([общий контракт адаптеров](P07-ADAPTER-CONTRACT.md)) с миграцией `044` (включая `D114` вилки цены по симптомам, `GET /api/v1/pricing/cities/{cityId}/faults` и порог `ЭКСПРЕСС`), общим пакетом `src/channels/shared/`, ядровыми дельтами, публичной страницей `/channels` (`D112`) и стильной 5-маршрутной шторкой фото `apps/miniapp` (`D113`), после которого адаптеры `VK`, `MAX` и `TG` разрабатываются независимо.

### P07-TG — клиентский Telegram adapter (**FROZEN / DEFERRED по D115 от 06.12.2026**)

- **Статус (D115, 06.12.2026):** **FROZEN / DEFERRED** из-за блокировок и рисков трансграничной передачи ПДн по `152-ФЗ`. Код клиентского адаптера не начинается; в админке `P07-ADM` канал удерживается выключенным (`offer_enabled = false`, `A-off`). Документация ([спецификация](P07-TG-SPEC.md) и [контракт реализации](P07-TG-CONTRACT.md) редакции 1.4, общий [контракт адаптеров](P07-ADAPTER-CONTRACT.md) ред. 0.12) сохраняется в архивной готовности.
- **Результат/модули (на случай будущего размораживания):** BotFather config+verified webhook/start/help/callback renderer (`Single Living Card` на Bot API 10.5, 3-карточный конструктор `А2` с поиском и вилкой цены `D114` + маршруты `miniapp-files.ts` для `04c` по `D104`/`D113`)/permission updates для клиентского сценария; реализация на встроенных модулях Node.js 24 без сторонних бот-SDK (`D107`) поверх `P07-ADAPTER-CORE` (`044`, `D108`); Telegram adapter вызывает те же application commands.
- **Зависимости:** P07/P00-ACCESS-TG и отдельное решение владельца на разморозку.
- **Тесты:** synthetic wrong/missing secret, update_id duplicate/reorder, token reissue/expiry, start required, callback query answer vs domain outcome, rate limits/403/429/timeouts. Real API и staging отдельно.
- **Критерий offline:** adapter и общие команды проходят contract/stub tests без сети и PII в deep links/payload. **Критерий live:** выполняется только при отдельном решении о снятии заморозки.
- **Риски:** блокировки платформы и риски трансграничной передачи по `152-ФЗ`.

### P07-VK — сообщество VK и клиентское VK Mini App

- **Статус документов и кода:** [спецификация](P07-VK-SPEC.md) и [контракт реализации](P07-VK-CONTRACT.md) редакции `1.13` (**документация `P07-VK-ACTIVE` принята владельцем `07.12.2026`** после 4-раундового аудита `PASS`; редакция `1.11` принята владельцем `06.12.2026`); **реализация Среза 1 (`D105` + `04c` `/vk/files` поверх `044`) принята владельцем `07.12.2026` в композиции `T`** после кодового аудита `PASS` ([аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)); код Среза 2 `P07-VK-ACTIVE` (миграция `047` строго после `045`/`046`, разблокировка `VK_MINIAPP_CONTACT`, `OPEN_APP`, `vk.cdn-downloader.ts`, `VK_MIRROR`) и отдельного UI-среза [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) (с [контрактом](P07-MINIAPP-UI-CONTRACT.md)) не начат ([план разворота](PRODUCT-PIVOT-2026-12.md)).
- **Результат/модули:** community token rights/events, Callback confirmation+secret/group/version, message_new/event/allow/deny normalization, лаконичные сервисные карточки и быстрые кнопки подтверждения в стандарте `D111` (`messages.edit` в окне 24 ч + `format_data` UTF-16, `Anchor-Down Reissue` по `D110`/`D118`), stable random_id retry, реализация без сторонних бот-SDK (`D107`). По `D117`/`D118` приоритетно проводится ранняя живая проверка `Q22` (`VKWebAppGetPhoneNumber` + `VKWebAppAllowMessagesFromGroup`), чтобы снять временный запрет `D105` и открыть единый визуальный интерфейс «Сервисной книжки» внутри VK Mini App.
- **Зависимости:** P07/P00-ACCESS-VK и доступный актуальный API contract для offline реализации; Q22, реальный admin доступ/разрешения и фактические quotas/client_info — приоритетно для живой проверки номера.
- **Тесты:** confirmation response не ordinary ok, wrong group/secret/schema, top-level event_id duplicates, object.event_id timely answer, ref не permission, allow/deny reorder fail-closed, send denied/privacy/rate limits/random_id same retry, verifyVkLaunchParams и подпись телефона `VKWebAppGetPhoneNumber`.
- **Критерий offline:** общие команды и VK adapter проходят fixtures/stub tests, без отдельных VK pricing/state rules. **Критерий live:** после `Q22` и отдельного разрешения — staging binding через VK Mini App, уведомления в чат-след и применимые client actions/updates; полные сценарии записи после P09B. Access/applicability evidence stored без secrets.
- **Риски:** monthly limits/token model неопределённы, расхождение признака верификации телефона до живой проверки `Q22`, callback version меняется.

### P07-MAX — изолированный MAX adapter по официальному API

- **Статус документов и кода:** [спецификация](P07-MAX-SPEC.md) и [контракт реализации](P07-MAX-CONTRACT.md) редакции `1.4` (`D115`, `D118` от `06.12.2026`); **реализация Среза 1 (`apps/api/src/channels/max/`, 6 тестовых файлов, `55` тестов) принята владельцем `07.12.2026`** в изолированной композиции `T` (`AS-MAX-01`, после 3-раундового кодового аудита `PASS`, в рабочем дереве без коммита, [аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-p07-max)); UI `/max/app` по `D118` — отдельный срез [P07-MINIAPP-UI](P07-MINIAPP-UI-SPEC.md) (с [контрактом](P07-MINIAPP-UI-CONTRACT.md)).
- **Результат/модули:** schema/render/normalize/auth-header validation/permission/stop adapters к общим ports (лаконичные сервисные карточки и быстрые кнопки через `PUT /messages`, `format: "markdown"`, `Anchor-Down Reissue`, единый визуальный интерфейс «Сервисной книжки» в мини-приложении/шторке MAX по `D118`, `max.miniapp-files.ts`, SSRF-безопасное скачивание с CDN по `D104`, `D110–D114`, нулевые сторонние бот-SDK по `D107`) и contract tests. Работа по **AS-MAX-01**, без real connections/регистрации/токенов; не отдельная business logic.
- **Зависимости:** P07/P00-ACCESS documentary API contract, приёмка владельцем для закрытия Среза 1 в `T`. **Нет зависимости от реального token, профиля/verification/moderation/договора MAX.**
- **Тесты:** isolated synthetic fixtures/stub transport с запретом network egress: HTTPS/TLS config validation, secret missing/wrong, durable inbox/30s protocol design, retry/unsubscribe/error200 parse, mid/callback/fingerprint strength, stopped events, peer rate-limit behavior. Fake только в tests, не в production adapter ветке.
- **Критерий:** common commands/expected errors идентичны VK/CORE, offline tests воспроизводимы; AS-MAX-01 не записан VERIFIED и MAX не опубликован/не отправляет. Report «adapter isolated-ready», не «MAX live-ready».
- **Риски:** фактическая technical/API/config compatibility при позднем подключении может отличаться от fixtures; подмена test-ready real-ready недопустима. Это не повод заранее блокировать core/MAX adapter или повторять договорное исследование.

### P07-ADM — CRM управление клиентскими способами A–E

- **Статус:** серверный контур `P07-06a` (`040–042`) принят владельцем `04.12.2026` в композиции `T` (коммит `618d1e3`); **UI-вкладка `P07-ADM-UI` ([спецификация](P07-ADM-UI-SPEC.md) ред. `1.5`, с T-монтированием `ChannelAdminModule` + `RouteFamilyPolicy` в `t-main.ts` и сборочным тестом `TELEGRAM_AUTH_ENABLED=0`, без миграций) принята владельцем `07.12.2026` в композиции `T`** после кодового аудита `PASS` ([аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)).
- **Результат/модули:** UI-вкладка CRM «Настройки → Клиентские каналы и способы подтверждения» (поверх готового backend `06a`), option cards с удержанием Telegram в `offer_enabled = false` (`A-off`) и флагом отключения staff TG-входа `telegram-miniapp` по `D115`, draft/publish catalog/history/audit, future config без connection, computed readiness/blockers, public filtered list+single intake snapshot; Settings/Channels/Requests/CRM.
- **Зависимости:** P03/P05/P07 + UX admin. Моделирование/isolated UI tests не требуют реальных токенов; public publication требует actual B–D/live per option.
- **Тесты:** N01–N12, permissions/manage vs publish vs connections, concurrent publications/ETag, disabled/no credentials/expired readiness отсутствуют public; A-off сохраняет старые requests/consents, real suspend отдельно.
- **Критерий:** enabled draft будущего MAX сохраняется без registration, publish enabled fail-closed; public только A∧B∧C∧D, а actual bind/send требует E. Intake принимает один channelSelection и snapshot versions; ни toggle, ни direct API не делает ready/verified/consent override.
- **Точные требования S1 (не реализация сейчас):** создать scheduled CONFIG/CREDENTIAL/WEBHOOK/TLS/ADAPTER check runs; `RecordChannelReadinessCheck` принимает run/evidence только trusted checker (`channels.readiness.record`), запуск — `channels.readiness.run`; `RecordLiveAcceptance` принимает actual authorized run/report только trusted recorder (`channels.live.acceptance.record`), запуск — `.run`; D вручную аттестует reviewer (`channels.evidence.attest`) с mandatory evidence_ref/purpose/protocol/validity. Для TG/VK reviewed terms+конкретный use case, не выдуманная platform справка; MAX purpose/binding в архитектуре и разработке принят AS-MAX-01 без повторного договорного inquiry; позднее actual connection/method/protocol compatibility+live proof не подменяются этим допущением. Согласовать интервалы/TTL/evidence owner, SSRF/egress guards и invalidation при version change. P01 это не реализует.
- **Приёмка S1/m1–m3/m5/m6/m10–m11:** N03/N08/N11/N12 расширены assertions без новых IDs: no evidence→publish409; replay/stale config results не создают current PASS; options.publish не даёт run/record/attest; FK(catalog,option_version) rejects чужой entry; C-tech отдельно от C-live; validation POST read+CSRF/idempotent/no side effects; DTO только public supportedActions; Q24 утверждён до намеренного zero-channel live release, outage все равно fail-closed. Все69 сценариев остаются в общем evidence.
- **Риски:** слияние A со suspend, требование E у anonymous visitor, stale GET→submit, скрытое включение телефона/массовое переписывание старых prefs, ручные ready flags без доказательства.

### P07-MAX-LIVE — отложенные регистрация, подключение и live acceptance

- **Статус документов и кода:** [спецификация](P07-MAX-LIVE-SPEC.md) и [эксплуатационный контракт](P07-MAX-LIVE-CONTRACT.md) редакции `1.10` (документация принята владельцем `06.12.2026`, контракт актуализирован `07.12.2026` под `VK-L5` `vkCrossChannelPolicyVerdict`); **реализация кода раннеров и портов `P07-MAX-LIVE` (`apps/api/src/channels/live/*`, `production-templates.ts`, `t-worker.ts`) принята владельцем `07.12.2026` в изолированной композиции `T`** после кодового аудита `PASS` ([аудит каналов §21](P07-CHANNELS-AUDIT.md#21-кодовый-аудит-и-приёмка-реализации-p07-vk-срез-1-p07-max-live-и-p07-adm-ui-07122026--pass-0-blocker-0-high-0-medium-0-low), без локального коммита по [`COMMIT-PROTOCOL.md`](COMMIT-PROTOCOL.md)); живые staging-прогоны не начаты.
- **Результат/модули:** фактические MAX профиль/verification owner, бот/moderation, действующие secret refs, actual purpose/protocol permission evidence, connection config/checks+live test; единый конвейер допуска активных российских каналов (`VK` `Q22`, `MAX` `Q21`; `TG` — `[FROZEN / D115]`, в резерве) через `P07-ADM` и закрытие live-шлюзов (`Q18-2`, `Q18-3`, `Q21`, `Q22`, без зависимости от замороженного `TG`). **Сейчас не выполняется.**
- **Зависимости:** отдельное позднее разрешение на реальные connection операции; P07-MAX и deferred operational checklist Q21 (не новый MAX business/legal approval вопрос). Для записи readiness/live evidence нужны соответствующие компоненты P07-ADM, но не завершение его полной приёмки и не публикация MAX. Публикация enabled MAX следует только после live acceptance; это устраняет цикл. Owner self-employed/RF residency уже факт, не open business status.
- **Проверки:** реальный HTTPS443/trusted chain/Authorization/current official host, hooks/secrets/retry, зарегистрированные цели SERVICE+needed actions/binding и lawful customer opt-in, permitted staging E2E. Полные confirm/reschedule/cancel требуют P09B; ранняя transport/binding/notification проверка не объявляется полной booking-приёмкой. Фактическая среда/credential version отражены в acceptance evidence.
- **Критерий:** все реальные prerequisites выполнены до live sends; успешный live staging test перед public offer/production. После него admin вправе publish A-enabled option, но не обязан. Принять AS-MAX-01 за evidence/перескочить блокирующее условие нельзя.
- **Риски:** отказ/задержка/лимит bot квоты, изменение terms/допустимого protocol, поэтому MAX остаётся unavailable для реальных отправок; core/TG/VK/isolated adapter при этом не блокируются.

### P09A — окна, смены и доступность (этап1)

- **Документация этапа:** [план `P09`](P09-PLAN.md), [спецификация `P09A`](P09A-SPEC.md), [инженерный контракт `P09A`](P09A-CONTRACT.md), [журнал аудита `P09`](P09-AUDIT.md).
- **Результат/модули:** city schedules+membership scopes и timezone snapshot **города визита**, глобальный technician lock/UTC capacity across cities, scheduling policies (переключатель сайта `LIVE_CAPACITY` / `STANDARD_WINDOWS` и ориентиры длительности по симптому/категории по `D124`, grid/buffers/timezone/DST/capacity, тарифные зоны `Q10` по `D129`), shifts/exceptions/presence, possible slots/express/no-candidate reasons, calendar read projections; Scheduling/API/CRM/public.
- **Зависимости:** P04/P05, утверждённые решения `D124`/`D129`/`D130` (`Q05`/`Q10`), реальные боевые значения настроек вводятся через API/CRM (`Q15`), ни геокодер ни GPS не добавляются без решения.
- **Тесты:** overnight/DST/edge buffers/[), capacity sweep baseline/end-before-start, оба режима `public_availability_mode`, absence vs holiday, no windows→manual preference, no capacity guarantee; типовые filters/map zone.
- **Критерий:** public availability учитывает все8 факторов §7.2 в режиме `LIVE_CAPACITY` (либо отдаёт стандартные интервалы в `STANDARD_WINDOWS`), никогда не возвращает PII/roster/гарантию; duration определяется по настроенному каскаду симптом → категория → политика города (`D124`). P08A availability gate в этой же ориентировочной группе этап1.
- **Риски:** смешать arrival window с временем занятости, count overlaps, universal EXCLUDE ломает capacity>1.

### P09B — назначения, версии визитов и customer confirmation

- **Документация этапа:** [план `P09`](P09-PLAN.md), [спецификация `P09B`](P09B-SPEC.md), [контракт БД и домена `P09B`](P09B-CONTRACT.md), [контракт API, каналов и доступа `P09B`](P09B-API-CONTRACT.md), [журнал аудита `P09`](P09-AUDIT.md).
- **Результат/модули:** city-scoped stable visits/immutable plans с city/area/address versions+visit timezone, current city+zone eligibility техников, reservations/history, manager candidates (с подсказкой длительности и пресетами `D124`)/manual assign/reschedule/reassign, 3 кнопки реакции мастера (`Acknowledge`, `TECH_TIME_PROPOSAL`, `Decline` с причиной) + `ExtendActiveVisit` и авто-освобождение остатка брони (`D125`), электронная памятка забора платы/техники в мастерскую и прямой выезд на установку от мастера + запрос звонка менеджера (`D127`), 4-ступенчатая защита ПДн и учёт `DO_NOT_CALL` (`D128`), customer confirm/change (с обязательным выбором новой даты/окна)/cancel/STOP pending, CRM calendar drag-drop/technician summary/workload.
- **Зависимости:** P09A/P06/P07 и принятые решения `D124–D130` (`Q04`/`Q05`/`Q10`/`Q12`/`Q19`) для доменной реализации. Адаптеры и реальные platform connections нужны только для соответствующей live all-channel acceptance; они не prerequisite изолированной реализации P09B (`D130`). Напротив, полная live-проверка подтверждения/переноса/отмены через канал требует готового P09B, поэтому ранний transport/binding smoke не объявляется полной приёмкой записи.
- **Тесты:**2 managers race, shift/absence/deactivate vs assign, failed reschedule old remains, same UUID/new version/old ack invalid, after departure immutable actuals/new linked visit, мастерская + прямой возврат мастером, 4 ступени ПДн `Q12` и `DO_NOT_CALL`, cancellation guard по lifecycle включая PAUSED/WAITING_PARTS returns, confirmation vs cancel cross-channels.
- **Критерий:** максимум разрешённой capacity, no autoassign, один current visit per request по принятому Q05; confirmed (клиентом или телефонной отметкой менеджера по `D126`) + tech ACK обе текущие до depart; future cancel releases booking не теряя order, поздний STOP не заявляется выполненным до outcome. Technician summary совпадает с calendar/query definitions.
- **Риски:** versioned actions без epoch, клиентская отмена обходит safe-stop, passive indefinite reservation.

### P09B-MPWA (бывш. P09B-MTG) — Мобильное рабочее место менеджера в PWA и уведомления

- **Документация этапа:** [план `P09`](P09-PLAN.md), [спецификация `P09B-MPWA`](P09B-MPWA-SPEC.md), [инженерный контракт `P09B-MPWA`](P09B-MPWA-CONTRACT.md), [журнал аудита `P09`](P09-AUDIT.md).
- **Место и границы (`D115`, `D119`, `D129`):** вместо служебного Telegram-бота `P09B-MTG` строится **полнофункциональное** мобильное рабочее место менеджера внутри единого PWA `apps/web` (`/staff/manager/*`): оперативный пульт очередей и алертов, карточки заявок с чатом, подбор и назначение/перенос мастеров, приём голосового кода (`D117` / `А1.2`), задачи реферальных выплат (`D123`), мобильный календарь (День/Неделя/Месяц), а также **полное редактирование месячных графиков смен, отпусков и рассмотрение заявок мастеров на отгул прямо с телефона** (`D129`).
- **Зависимости:** P02-02/03/04 и профиль сессии `STAFF_PWA` (`045`), P05/P06, P09A/P09B и принятые `D124–D130` (`Q04`/`Q05`/`Q12`/`Q18`/`Q19`).
- **Критерий:** веерные уведомления активным менеджерам города с `dispatch.manage` идут через `Web Push` (VAPID, **строго без ПДн клиента в payload** по `152-ФЗ`) с опциональным дублем в личный аккаунт ВК или MAX сотрудника; при молчании мастера дольше `ack_sla_minutes` поднимается сигнал `ACK_OVERDUE` без авто-снятия заказа роботом (`D129`). Сценарий уведомление → заявка → подходящие мастера → выбор → подтверждение атомарно проходит под locks; тесты проверяют гонку двух менеджеров, редактирование месячных смен с телефона, идемпотентность, права и отзыв сессии.

### P08A — сайт, клиентское PWA «Сервисная книжка» и формы: инженерная готовность

- **Документация этапа:** [план `P08`](P08-PLAN.md), [спецификация `P08A`](P08A-SPEC.md), [серверный контракт `P08A`](P08A-CONTRACT.md), [UI-контракт `P08A`](P08A-UI-CONTRACT.md), [журнал аудита `P08`](P08-AUDIT.md).
- **Результат/модули:** 10 блоков §4.2 / mobile-first / быстрая форма заявки, callback / detailed no-call, dynamic public channel catalog client, необязательное клиентское PWA **«Сервисная книжка»** (ярлык после оформления/закрытия без навязывания на входе по `D116`), экран голосового проверочного кода менеджеру и защищённая ссылка на гарантийный талон (`D117`), вход по реферальной ссылке/промокоду (`D123`), локализация шрифтов/ассетов в РФ по `152-ФЗ` (`D115`), coverage/slots, SEO из published content; никаких provider-specific бизнес-правил.
- **Зависимости:** P03/P05/P09A/UX + стабильный catalog/binding API contract + [план разворота](PRODUCT-PIVOT-2026-12.md). Test fixtures только в тестах; production использует реальный endpoint/core и текущую A–E политику.
- **Тесты:** mobile/accessibility/валидация/сохранение шагов/network retry/no false success; 0/1/2/3 доступных способов каталога, ровно один выбор, отсутствие ready/secret fields; проверка реферальной ссылки/промокода, локальной статики без зарубежных CDN, защищённой ссылки талона без утечки ПДн.
- **Критерий:** сборка + компонентные/контрактные tests пройдены, динамический каталог работает с ВК/MAX и/или звонковым путём; это **не** live acceptance no-call и не публикация клиентам.

### P08B — live и release-приёмка клиентских путей

- **Документация этапа:** [план `P08`](P08-PLAN.md), [спецификация `P08B`](P08B-SPEC.md), [инженерный контракт `P08B`](P08B-CONTRACT.md), [журнал аудита `P08`](P08-AUDIT.md).
- **Результат/модули:** реальный callback→CRM, голосовой код менеджеру (`D117`) и detailed no-call→verified request grant→queue для активных российских каналов (ВК + VK Mini App / MAX); published catalog/admin controls, real content/legal/consents/Avito/контакты.
- **Зависимости:** P08A/P07 core. Для no-call нужен **не менее одного опубликованного готового мессенджера** (ВК или MAX, A∧B∧C-tech∧C-live∧D), фактический адаптер и применимая E. Для отдельного callback-only выпуска Q24 уже принято бизнес-решение.
- **Тесты:** original25/M/X/N применимые к сайту; live linking через VK Mini App / MAX / голосовой код, ярлык «Сервисной книжки» и талон, snapshot after admin-off, screenshot+manual UX approval; нет индексации staging/CRM и ПД в аналитике.
- **Критерий:** каждый предлагаемый путь работает. Telegram остаётся выключенным (`A-off`, `D115`) и отмечается как замороженный. Общая матрица из 69 сценариев сохраняется.
- **Риски:** admin toggle принимается за live permission; релиз с формально готовой UI, но ни одним usable каналом.

### P10 — Рабочее PWA-приложение мастера и единая PWA-оболочка сотрудников (бывш. Telegram Mini App)

- **Результат/модули (`D115`, `D119`, `D121`):** мобильный контур мастера `/staff/master/*` внутри единого PWA `apps/web` (и доступ админа в PWA для `/crm/*`): Сегодня/Заказы/Расписание/Доступность/История/Профиль, ack/decline/depart/arrive/diagnostics/parts pause, предвизитная наценка `%` на весь чек до первой сметы (`D121`), private files, офлайн-черновики и очередь доотправки фото; профиль сессии `STAFF_PWA` в `web-auth` для роли `TECHNICIAN` (первый вход по логину/паролю от админа, далее постоянная сессия на привязанном устройстве с мгновенным отзывом через `auth_version`), `Web Push` строго без ПДн + дубль в ВК/MAX.
- **Зависимости:** P02/P03/P09B/UX/Q12 и расширение `web-auth` на `TECHNICIAN` (`STAFF_PWA`); не зависит от Telegram.
- **Тесты:** перекрёстная изоляция `TECHNICIAN` от `/crm/*`, отзыв сессии при блокировке / смене `auth_version`, чужие/current old assignments, PII temporal redaction, запрет изменения `%` предвизитной наценки после показа сметы, offline/loading/empty/retry, explicit customer confirm guard, отсутствие ПДн в `Web Push` payload.
- **Критерий:** активный назначенный мастер работает с реальным backend в PWA, не видит чужое/исторический полный адрес, не создаёт смену вне утверждения, не может поднять наценку после показа сметы.
- **Риски:** cookie/session утечка на общем устройстве без отзыва, незафиксированная предвизитная наценка после показа сметы, ПДн в push payload.

### P11A — API/CRM смет (параллельно P10)

- **Результат/модули:** cumulative quote revisions/lineage, предвизитная наценка мастера `%` на весь чек с авто-округлением каждого подпункта до шага админа и жёстким замком после первого показа сметы (`D121`), справочник жёстких кнопок скидок админа и свободное сложение со скидками и реферальными бонусами с полом `>= 0 ₽` (`D122`, `D123`), header money breakdown+rounding trace, прозрачная раскладка для CRM (база → `%` мастера → смета → скидки → итог), send/approve/decline/question/expire/new-version.
- **Зависимости:** P04 (с расширением `P04-EXT` по `D120–D123`)/P05/P07/P09B contract, Q04/Q06–Q11.
- **Тесты:** master price spoof, блокировка повышения `%` наценки после показа сметы, корректное округление каждой позиции (работы и запчасти), свободное сложение любых скидок и бонусов до пола `0 ₽`, old amount snapshot, expiry vs approval, stale quote/cross-channel buttons, new revision pauses new work without erasing old debt.
- **Критерий:** current approved quote и offered quote различаются явно, клиент всегда видит ровные цены до ремонта, CRM видит полную раскладку наценки и скидок, все monetary components воспроизводимы.
- **Риски:** попытка поднять наценку после согласования, округление на уровне итога вместо подпунктов, расхождение раскладки в CRM.

### P11B — Сметы в едином клиентском UI (Сайт/PWA, VK Mini App, MAX) и чатах

- **Результат/модули:** единый наглядный клиентский UI сметы в «Сервисной книжке» (Сайт/PWA + VK Mini App + MAX) + лаконичные карточки и кнопки согласования в чатах ВК и MAX (`D118`), а также мобильный экран сметы и показательных скидок в PWA мастера. Telegram остаётся замороженным (`D115`).
- **Зависимости:** P11A/P10/VK & MAX isolated adapter contracts/P07-ADM/UX для engineering; actual adapter access нужен только live приёмке каждого активного provider, MAX в P07-MAX-LIVE позднее.
- **Тесты:** engineering: одинаковая детализация/actions в едином UI и чатах ВК/MAX, quote chunking/version/question/duplicates/allowlist. Live acceptance каждого активного provider — реальные permitted staging sends/decisions.
- **Критерий:** одна application-команда/результат независимо от интерфейса, перечёркнутая цена и экономия при скидке отображаются прозрачно, callback UX pending не выдаётся за business completion.
- **Риски:** разные суммы/состояния в чате и визуальном UI, rate limits кнопок, template version drift.

### P12 — фактические отчёты и платёжные отметки

- **Результат/модули:** immutable report revisions/one quote per revision/work lineage, применение при клиенте показательных кнопок скидок админа (`D122`) и списание бонусных рублей «Копилки» (`D123`), коррекция срока гарантии мастером/менеджером в рамках лимитов админа (`D120`), no-repair outcomes, manager review/correction; ledger receipts/reversal/refund allocations/balance; WorkOrders/Payments/CRM/PWA мастера.
- **Зависимости:** P11A/B engineering acceptance, Q07/Q08/Q09, approved payment methods.
- **Тесты:** mixed-request/quote lines DB rejection, cumulative qty across revisions/visits, finish visit releases reservation, применение скидки без отказа при наценке `0%` и с полом `0 ₽`, гарантийный срок строго в коридоре `min..max` админа, receipt повтор/overpay/multiple payment/refund duplicate/cross account/net constraints.
- **Критерий:** submit→TECHNICIAN_COMPLETED+visit FINISH+release+outbox атомарно; скидки и гарантия фиксируются воспроизводимо; payment записывает фактическую сумму.
- **Риски:** выход срока гарантии за коридор админа, отрицательный итог чека при сложении скидок, выдавать mark за банковское подтверждение.

### P13 — закрытие, гарантийные талоны, реферальная программа, revisits и аналитика

- **Результат/модули:** unique closure+amendments/as_of balance, автоматический расчёт срока гарантии `6–12 мес` по самой сложной работе из прайса + выпуск неизменяемого **Электронного гарантийного талона** в «Сервисную книжку» и чат ВК/MAX (`D120`), `REVISIT_REQUIRED` parent/child workflow (вход по кнопке *«Обратиться по гарантии»* в талоне), двухрежимная **реферальная программа** (`BONUS_WALLET` / `CASHBACK_PAYOUT`, snapshot при подаче заявки другом, начисление/задача выплаты после закрытия и полной оплаты, подсветка совпадения квартиры для менеджера при `CASHBACK_PAYOUT`, `D123`), все KPI§9.7/definitions/cohorts/technician attribution/sources; Requests/WorkOrders/Payments/Analytics/CRM.
- **Зависимости:** P09B–P12, Q05/Q07–Q09/Q14/Q15/Q19.
- **Тесты:** concurrent close one record, unpaid closed debt retained, автоматический подбор гарантии по max-сложности работ, запрет самоприглашения и повторного клиента в рефералке, сохранность обещанного типа награды при переключении тумблера в админке до закрытия заказа, несгораемость накопленных баллов, подсветка совпадения квартиры при `CASHBACK_PAYOUT`, linked revisit не наследует finance/grants автоматически/не двойной count.
- **Критерий:** full order cycle работает; электронный талон доставляется и доступен по защищённой ссылке; реферальные начисления/выплаты срабатывают строго после закрытия и полной оплаты; «сумма оплат, отмеченных в системе» не «банковская выручка».
- **Риски:** переключение режима рефералки ломает обещание по уже созданной заявке, двойной счёт гарантийных визитов, зависший parent.

### P13P — исполнение retention/обезличивания и восстановление ПД

- **Результат/модули:**privacy jobs+assignee/approval/hold/checkpoint, field/file deletion matrix, abandoned submits/session/orphan cleanup, encrypted inbox/messages/payload TTL+tombstones, backup deletion ledger/reapply after restore; Legal/Files/Notifications/Operations.
- **Зависимости:** P03/P05/P07 schema, Q13/Q20 concrete retention/incident owner, before real-data production.
- **Тесты:**held record not erased, unheld scopes anonymized across snapshots/comments/files/queue, financial references remain, same-phone other customer safe, retry job idempotent, restored backup rescrub before opening service.
- **Критерий:** ни ручного SQL как единственного удаления, ни «RESTRICT значит хранить вечно»; отчёт доказательств без ПД, секреты/keys/backup доступы отделены.
- **Риски:** revocation mistaken erasure everything, восстановление воскресило PД, DSAR requester не verified.

### P14 — сквозная приёмка/security/load/restore

- **Результат/модули:**evidence по всем69 сценариям (25 исходных+20 M+12 X+12 N), threat review/remediation, нагрузочный/UX/a11y отчёт, BД+objects restore/off-host backup/alerts/outbox outage exercises; tests/all apps/infra.
- **Зависимости:** P08A/P13/P13P engineering acceptance и agreed data/device/network/concurrency/observability/RPO/RTO для independent checks. Все actual platform gates/P07-MAX-LIVE — только prerequisite полной live части25/M и final production acceptance, не начало isolated security/load tests.
- **Тесты:**таблицы ниже, api p95≤500мс без внешних/тяжёлых uploads, LCP≤2.5с при согласованном профиле; no PII telemetry, secret/dependency/license scans, stale callback/lease,3 provider outages/rate limits/uncertainty.
- **Критерий:** actual reproducible evidence, нет critical/high security defect, restore БД+file versions+deleted-data ledger проверен, residual risks accepted владельцем; поддержка/MAX approval не маскируются passing unit tests.
- **Риски:** SQLite, фальшивая нагрузка, внешний provider SLA не наш p95, backup без объектов.

### P15 — production и передача

- **Результат/модули:**РФ host/DB/S3/backups, TLS/domain/реальные bots/communities/secrets, migration release/rollback compatible app, readiness/pilot/handover.
- **Зависимости:** P14,Q13/Q15/Q18/Q20–Q23, legal/fiscal decisions, assigned ops/privacy owner, bot contracts/access, полноценный scope все3 либо отдельный explicit partial release.
- **Тесты:**safe smoke без персональных fixtures в Git, hook/key rotation cutoff, employee revoke, backup/ingress unsubscribe/independent alert, rollback supported schemas, incident drill.
- **Критерий:**переданы исходники/Git/lock/миграции, OpenAPI, local/deploy/users/bots3+MiniApp/backup-restore/privacy/incident instructions, env.example без secrets, tests evidence/known limitations/license inventory; secrets отдельным protected каналом.
- **Риски:** production с неуказанным оператором/городом/ценой/terms, реальные ПД в staging, отказ платформы после запуска, отсутствие поддержки.

### GEO-R3.2 — порядок географии без расширения P01 в бизнес

| Когда | Что обязательно закладывается / результат | Проверяемое завершение |
|---|---|---|
| Этап0/P01 до первых domain migrations | Canonical city/zone/district/version модель DB§3.8 и city-aware application ports. P01 только documentary review+synthetic FK/timezone/price-scope proof в изолированном test schema | Не создана public city CRM/доменные geography tables на foundation; proof показывает cross-city references rejected, same-tech lock глобальный, поле city не зашито global constant |
| P03 | Cities+immutable settings versions; existing service_areas gains city+coverage versions; optional administrative districts/M:N FULL/PARTIAL; membership структуры, one active city server-context, company/local settings split | Не менее2 synthetic cities можно вне production fixtures связать существующими fields без ALTER; district≠service area; PARTIAL/FULL не доказательство конкретного адреса; реальные данные только владельца |
| P04 | City price/rule versions/public estimates с первой migration; common catalog и pricing engine, нет global fallback | Один item имеет разные concurrent periods/amounts в2 synthetic cities без overlap false-positive; чужой city source denied, accepted snapshot не меняется |
| P05 | Request/F city non-null даже callback, address snapshots city/area/district/version, lifetime request city | V1 клиент не выбирает город; raw forged city rejected; настройки поменялись→committed snapshot/replay неизменны |
| P09A/B | City shifts/timezone snapshots+valid tech city/zone permissions; visit city same request; UTC capacity всех cities | G01–G07 assertions +X02/X05/X06/X08 пройдены, same tech не назначен одновременно в разных городах |
| Перед launch2 | Actual city settings/зоны/прайс/memberships/контакты и readiness, public route/selector UX, CRM filters/scopes/report periods, межгородские manual travel blocks | Новый city активируется данными/настройками/экранами поверх тех же FK, а не переделкой request/appointment/price keys. Нет tenants/GIS/route optimizer |

**G01–G07 — вложенные geography assertions**, подробно DB§3.8; верхняя матрица69 IDs/46 audit rows не меняется. География city-aware заранее согласуется до business migrations, но факт будущих городов одной компании **уже утверждён**, не новый вопрос владельцу. Остаются только реальные названия/контакты/часовые пояса/правила покрытия/прайс и UX второго запуска.

## 4. Исходные 25 сценариев ТЗ (номера сохранены)

| № ТЗ | Сценарий / обязательный результат | Подэтапы / evidence |
|---:|---|---|
| 1 | Callback → CALLBACK_REQUIRED, менеджер notified | P05/P06/P07; API/tx/outbox E2E |
| 2 | Подробная заявка + **Telegram** → привязана, manager queue | P05/P07-TG/P08A/P08B; real TG E2E, multi-channel extension не заменяет этот сценарий |
| 3 | Без Start → **WAITING_TELEGRAM_LINK**, нет unsolicited TG | P05/P07-TG/P08A/P08B; exact legacy code; VK/MAX аналоги M02 |
| 4 | Фото checked/private/authorized | P03/P08A/P08B/P10; MIME/quota/IDOR |
| 5 | Вне зоны → честный warning/manual review | P05/P08A/P08B/P09A; ранний consent либо explicit manual district policy |
| 6 | Занятое окно не подтверждается | P09A/B/P08A/P08B; availability/assignment race |
| 7 | Manager assign проверяет skills/shift/overlap | P09B; PostgreSQL integration |
| 8 | Два менеджера на одно время → только допустимая операция | P09B; concurrent tx, capacity1 test |
| 9 | Mini App validates initData/rights | P10; official vectors+real TG |
| 10 | Unknown Telegram user denied | P02/P10; negative auth |
| 11 | Work price из каталога, T не меняет | P04/P11/P12; mass assignment reject |
| 12 | Arbitrary work не в total, approval request | P11A/B; DTO+policy |
| 13 | Allowed discount detail+audit | P04/P11; authority/snapshot tests |
| 14 | Overlimit → A approval or rejection | P02/P11A; separate decision evidence |
| 15 | Quote decline не IN_PROGRESS, decision retained | P11A/B; TG + M provider matrix |
| 16 | Changed quote → new revision+reapproval | P11A/P12; stale callbacks/current approval |
| 17 | Report→TECHNICIAN_COMPLETED+manager event | P12; visit finish/release+tx |
| 18 | Payment amount/method/status, price unchanged | P12; immutable ledger |
| 19 | Amount discrepancy visible | P12/P13; under/overpay retained |
| 20 | Manager CLOSED, history/money preserved | P13; unique closure/as_of/permissions |
| 21 | **Telegram outage** не теряет request, notification retry | P07-TG/P14; original TG scenario сохранён, других providers M14 |
| 22 | Price change не меняет closed sum | P04/P11–P13; snapshot regression |
| 23 | Manager reschedule rechecks/history/notifies both | P09B/P10; current plan version+both recipients |
| 24 | Deactivated employee blocked/history stays | P02/P10/P13; revoke race |
| 25 | Чужой request denied, no disclosure | Все protected APIs, endpoints/actions/files/quotes IDOR |

## 5. Дополнительные сценарии трёх клиентских каналов

**Не заменяют и не перенумеровывают §4.** M01–M20 выполняются как общие тесты и provider matrix TG/VK/MAX, если применимо; недоступный законно MAX означает blocked live acceptance, не passed.

| ID | Сценарий / точный ожидаемый результат | Подэтап |
|---|---|---|
| M01 | Один клиент связывает3 аккаунта с одной заявкой; каждый dual proof, никакого all-customer access | P07/adapters |
| M02 | VK не allow / MAX не start / TG не Start → нет message/dispatch, current provider waiting state, honest recovery | P05/P07/P08A/P08B |
| M03 | Пересланный deep link в чужом аккаунте без исходной F-сессии → только CLAIM, нет request PII/grant | P07 |
| M04 | Challenge expired/reissued/used, чужая connection/provider/F → reject, повтор не открывает новое право | P07 |
| M05 | Confirm предложенного окна current version через каждый messenger → один confirmation, не цена/не autoassign | P09B |
| M06 | Reschedule request → PENDING change request, прежнее время не меняется до manager transaction | P09B |
| M07 | Manager меняет план → new immutable version, старые CONFIRM/ACK/buttons недействительны, повторное уведомление | P09B |
| M08 | Client future booking cancel → release только visit, request WAITING_ASSIGNMENT либо прежняя return stage; scope показан | P09B |
| M09 | Cancel когда мастер en-route/return PAUSED/WAITING_PARTS → STOP_PENDING, safe ack/reconcile до terminal | P09B/P12 |
| M10 | Cross-channel confirm/cancel/quote decisions concurrently → один последовательный domain outcome, stale ответ объяснён | P07/P09/P11 |
| M11 | Отзыв service opt-in/платформенный deny/stop → queued sends invalidated, нет автоматического re-opt-in от старого event | P07/adapters |
| M12 | Primary недоступен + explicit fallback разрешён → только scoped verified endpoint/purpose, актуальная version, history сохранена | P07 |
| M13 | Fallback не разрешён/все каналы blocked → CRM alert, **нет звонка**; явный PHONE allow открывает только соответствующий task | P07/P06 |
| M14 | TG/VK/MAX timeout/429/5xx/200error/uncertain send → backoff/lease/attempt log, no business rollback/duplicate effect | P07/P14 |
| M15 | Wrong webhook secret/connection/group/schema/replayed event → reject/dedupe; provider ACK только после durable receipt | Adapters |
| M16 | MAX no global update_id: message/callback/lifecycle type keys+strength; duplicate не повторяет action, no false monetary command from fingerprint | P07-MAX |
| M17 | Template v1 отправлен, v2 опубликован: history content/allowlist version воспроизводимы, forbidden phone/address variable rejected | P07 |
| M18 | Смена primary preference при pending send → same intent/new route generation, old pending invalidated; SENT history неизменна | P07 |
| M19 | Пользователь3 каналов не получает staff Mini App права через customer grant; staff unknown denied | P02/P10 |
| M20 | MAX owner premise AS-MAX-01 принята, но actual connection/technical readiness/live acceptance ещё нет → public/send не ready; отсутствующие B/C не подменяются assumption/token одним полем. **R3.2 уточняет старый contract-gate test**: повторного договорного запроса нет, core/adapter продолжают разработку | P07-MAX isolated negative test / P07-MAX-LIVE / P15 |

## 6. Дополнительные технические сценарии аудита

| ID | Expected invariant | Подэтап |
|---|---|---|
| X01 | Full command×WF states allow/deny, включая return visit logistics и PAUSED | P05/P09/P11 |
| X02 | Appointment reschedule same stable ID/new version, rollback old booking, address snapshot recheck | P09B |
| X03 | Quote expiry job delayed: deadline всё равно blocks APPROVE; accepted agreement не истекает | P11A |
| X04 | Cumulative work lineage across quote/report revisions: old performed qty не считается дважды | P11A/P12 |
| X05 | Money breakdown/rounding/version/zero price invariants, negative/mixed component rejected | P04/P11 |
| X06 | Concrete/composite FK: orphan/wrong request/quote/report/file owner insertion denied DB | P01/P05/P12 |
| X07 | Receipt retry/double reverse/refund over source/cross account rejected; overpaid facts preserved | P12 |
| X08 | Dashboard snapshot equals filtered registry, technician summary equals calendar/definitions | P06/P09/P13 |
| X09 | Privacy hold+erase+orphan cleanup+backup rescrub, audit/money references remain | P13P/P14 |
| X10 | Missing/old rotated secret/session/role permissions reject; audit UPDATE/DELETE denied runtime role | P02/P07/P10 |
| X11 | Crash after provider accepted before SENT, lease generation stale writer, outbox fanout replay, no duplicate domain effect | P07/P14 |
| X12 | Idempotency cache cleanup retains domain tombstone, contract backward compatibility/cached Mini App upgrade safety | P01/P07/P10 |

## 7. Сценарии административного управления N01–N12

Новые проверки **дополняют**, не меняют IDs/содержание original25, M01–M20, X01–X12. Синтетические B–E fixtures проверяют ядро/adapter изолированно, но не создают actual live evidence.

| ID | Сценарий / критерий | Подэтап |
|---|---|---|
| N01 | CRM показывает все3 равноправных providers и отдельные A/B/C/D/E context; future MAX без connection доступен для draft, не для публичного выбора | P07-ADM |
| N02 | Enabled draft без credentials сохраняется как намерение, public list неизменен; никаких вызовов регистрации/send | P07-ADM |
| N03 | Publish enabled при B missing/C failed/D pending/no live acceptance →409 blockers, прежний catalog неизменен; readiness=true/verified=true из PATCH rejected | P07-ADM |
| N04 | Public purpose REQUEST_CONFIRMATION возвращает только A-enabled∧B∧C∧D, без disabled/unready/unavailable rows/причин/secret IDs; unsupported purpose не ослабляет guards | P07-ADM/P08A/P08B |
| N05 | A-off при healthy connection убирает способ для новых заявок, не меняет snapshot/primary/grants/consents старой; существующий waiting bind продолжим при B–D/E | P05/P07-ADM |
| N06 | Клиент submit выбирает ровно один provider/optionVersion/catalogVersion; неизвестная/чужая/двойная selection отклонена, принятый выбор неизменяемо сохранён до binding | P05/P08A/P08B |
| N07 | Catalog changed/off или readiness expired между GET и submit →409, обновить список без silent switch/лишней заявки; idempotent replay committed submit возвращает прежний результат | P05/P07-ADM |
| N08 | M/T без capabilities не меняют A/publish; два A concurrent publish дают один current catalog и audited conflict, история old/new/reason/scope без secrets | P02/P07-ADM |
| N09 | После публикации connection revoke/suspend/D denial исключает новые offers и blocks old real sends с alerts, но старые consent/preference snapshots не переписаны, phone не включён | P07/P07-ADM |
| N10 | A/B/C/D ready ещё не E: до customer proof/opt-in/platform allow нет unsolicited message/request grant; admin toggle не создаёт consent за клиента | P07/P07-ADM |
| N11 | MAX AS-MAX-01/owner RF self-employed/offline tests → не VERIFIED/live_ready; isolated adapter работает без token в tests, public MAX отсутствует до actual prerequisites/live PASS | P07-MAX/P07-ADM |
| N12 | Меняется connection reference/provider catalog revision: старый request endpoint не подменяется; только explicit existing-request change создаёт новую preference/evidence. Credential/protocol relevant version change инвалидирует соответствующий acceptance и fail-closed offer | P07/P07-ADM/P07-MAX-LIVE |

## 8. Launch checklist и остановка

Реальные город/название/контакты/IANA zone/office+staff hours/зоны/прайс+детали/diagnostics/travel/надбавки/лимиты/express/warranty/Avito и legal документы заполнены владельцем; не hardcoded fake values. Platform evidence current, staging/prod separate, TLS/secrets outside Git, service/auth permissions и message opt-in каждой площадки подтверждены. Полная приёмка всех3 либо explicit partial pilot decision Q23. Все **69 сценариев:25 исходных+20 M+12 X+12 N** и вложенные G01–G07 географии учтены в release evidence (PASS либо явный применимый BLOCKED/отдельно принятый partial-scope outcome; BLOCKED не означает PASS), RPO/RTO и нагрузочный профиль приняты. Назначены ops/privacy/incident owners, independent alerts, DB+objects backup/restore/deletion ledger tested. Applicable legal/fiscal/incident notification duties подтвердил юрист, no overclaimed legal audit.

**Контур P02 (P02-01—P02-06) реализован и закоммичен.** Владелец принял P03-01 и отдельно выбрал переход к P03-02. Матрица прав и реализация P03-02 приняты. После этого владелец выбрал остановку; затем прямым поручением 21.11.2026 начат P03-03 — он реализован, проверен и **принят** владельцем 21.11.2026 в 21:34 в synthetic внутреннем scope (внутренние порты и данные, без HTTP/capability; [контракт](P03-03-CONTRACT.md)), срез зафиксирован в `9116812`. В P03-04 приняты срез A (`7d92122`) и срезы B1+B2 (`e44fae8`, 22.11.2026). Исторически реализация C/D/E находилась в рабочем дереве поверх `e44fae8`; принятый срез зафиксирован в `dd87cb4` и опубликован в baseline `225af45`: миграции `016`/`017`, каталоги `file-processing`/`file-lifecycle`/`file-access`/`file-privacy`/`file-restore`/`file-ledger`, `infra/file-processing`/`file-ledger`/`file-restore`, одиннадцать тестовых файлов и прямая зависимость `sharp@0.35.5`. После первого полного Astra A→E исправлены три MUST; повторный полный Astra A→E — PASS (22.11.2026); [актуальный статус P03-04 и evidence](P03-04CDE-CONTRACT.md#6-current-status-and-evidence). На момент приёмки P03-04 владелец разрешил его commit/push и поручил не начинать P03-05; позднее он отдельным поручением открыл P03-05. 22.11.2026 владелец принял P03-05 в synthetic scope: P03 — 100% по приёмке (5 из 5). Отдельный полный аудит Astra P03-01…P03-05 — PASS; условие разрешения на commit и публикацию P03-05 в GitHub выполнено: `7799b86` опубликован, [GitHub Actions 44983060539](https://github.com/Good-Eli/fixlevelup/actions/runs/44983060539) — success. **P04 открыт прямым поручением 22.11.2026** (план — Gate 0 PASS) и **принят полностью, 4 из 4**: `d04758c`, `2a29c79`, `39d1c72`, `30079d3`, межсрезовые исправления `7a60d4c`, итоговый [FULL ASTRA P04 — PASS](P04-AUDIT.md) 22.11.2026. **P05 открыт отдельным поручением 23.11.2026**: P05-01 принят владельцем исторически (`f2caab05`); P05-02/P05-03/P05-04 реализованы; full-stage technical Gate повторяется на исправленном exact candidate, поскольку предыдущий зелёный run пропустил оба attachment HTTP engine cases. Production/live границы и отдельные gates зависимых модулей сохраняются. Для зависимых модулей сохраняются их gates. Исторические документы R2/R3.2 сами по себе не разрешают регистрацию bots/сообществ, production-операции или новое расширение scope.
