# P04-EXT — расширение каталога и городских политик под гарантию, наценку мастера, скидки и реферальную программу (`D120–D123`)

**Редакция 1.4 · 06.12.2026 (статус актуализирован `07.12.2026`: документация принята владельцем `06.12.2026`; реализация и миграция `046` приняты владельцем в изолированном контуре 07.12.2026 и находятся в рабочем дереве; прошла все раунды кодового zero-trust и adversarial-аудита с итоговым `VERDICT: PASS`; добавлено опускание дефолтных ключей в `ruleFields()`/`policyFields()` для сохранности Playwright-теста `p0404-catalog.spec.ts`, и закреплён `effectiveOrder` + явный активный join `price_rule_periods` / `effectiveNow('p')` для `showcaseOnly=true` в `page.ts`/`reads.ts`).** Учтены решения владельца `D120–D123` ([`DECISIONS`](DECISIONS.md#поворот-на-российские-каналы-152-фз-единое-pwa-и-механики-роста--решения-владельца-d115d123-от-06122026), [план разворота](PRODUCT-PIVOT-2026-12.md)), базовые контракты принятого этапа `P04` ([`P04-PLAN.md`](P04-PLAN.md), [`P04-01..04-CONTRACT.md`](P04-01-CONTRACT.md)) и паттерн аддитивного расширения `P04` из миграции `044` (`D114`).

[Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

[Инженерный контракт P04-EXT](P04-EXT-CONTRACT.md) · [План разворота 06.12.2026](PRODUCT-PIVOT-2026-12.md) · [План P04](P04-PLAN.md) · [Контракт P04-02](P04-02-CONTRACT.md) · [Аудит P04](P04-AUDIT.md)

---

## 1. Цель, пререквизит и строгие границы этапа

`P04-EXT` (шаг 4 дорожной карты разворота) расширяет принятый и входящий в релизную сборку `R` контур каталога и ценовых политик (`P04`: `catalog_item_versions`, `price_rule_versions`, `pricing_policy_versions`, pure-движок `pricing/engine`, кодек `pricing/codec`, OpenAPI `@fixlevelup/p03-contracts/p04` и админку `/crm/access` → P04) четырьмя бизнес-механиками роста, необходимыми для последующих этапов `P10-PWA`, `P11A/B`, `P12` и `P13`.

**Пререквизит миграций:** физическая миграция `046` (`20261210000100_p04_ext_warranty_markup_referral`) строится строго после миграции `045` этапа [`STAFF-PWA-CORE`](STAFF-PWA-CORE-CONTRACT.md) (обе миграции уже созданы в рабочем дереве без коммита; следующей плановой миграцией является `047` этапа `P07-VK-ACTIVE`), так как цепочка миграций в `auth-db-fixture.ts` и `p07-profile-catalog.ts` обязана быть непрерывной.

### 1.1. Что входит в `P04-EXT`

1. **Гарантия на работы `6–12 мес` и городской коридор ручной корректировки (`D120`):**
   - привязка уровня сложности (`complexityTier`) и базового срока гарантии (`warrantyMode: 'NONE' | 'MONTHS'`, `warrantyMonths`) к версиям работ каталога (`catalog_item_versions` с `kind = 'WORK'`); для `DIAGNOSTICS`, `PART`, `MATERIAL`, `TRAVEL` строго фиксируется режим без гарантии (`'NONE'`);
   - настройка допустимого городского коридора ручной корректировки (`warrantyMinMonths..warrantyMaxMonths`, например `6..12`) в `pricing_policy_versions` без зашитых боевых значений по умолчанию (`Q06/Q10`);
   - чистая детерминированная функция расчёта `resolveOrderWarranty(...)` в `pricing/engine`: автоматически выбирает **максимальный** базовый срок среди выполненных работ заказа и валидирует ручную корректировку мастера или менеджера строго внутри городского коридора (при диагностике без работ — `0 мес`).
2. **Потолок скрытой предвизитной наценки мастера и шаг авто-округления каждого подпункта (`D121`):**
   - настройка потолка предвизитной наценки `maxMasterMarkupBps` (`0 .. 10000` bps; `0` = выключено до явной настройки админом) и шага авто-округления позиций сметы `itemRoundingStepMinor` (`1`, `100`, `500`, `1000`, `5000` [50 ₽], `10000` [100 ₽], `50000` [500 ₽]) в `pricing_policy_versions`;
   - расширение pure-движка (`calculatePricingV2` + `codec` `version: 2`, при 100% сохранении `calculatePricing` `version: 1`): применение скрытого `masterMarkupBps` ко **всему чеку целиком (работы, материалы, запчасти, диагностика, выезд)** и автоматическое округление **каждого отдельного подпункта** до `itemRoundingStepMinor`;
   - разделение проекций: полный прозрачный след расчёта для CRM (база каталога → `%` мастера → эффект округления → показанная смета → скидки → итог) и клиентская проекция `toClientQuoteProjection(...)`, в которой скрыты база каталога, `%` наценки и дельта округления (соблюдение ЗоЗПП РФ: клиент до начала работ согласует ровные цены по каждой позиции).
3. **Жёсткий справочник показательных кнопок скидок и свободное сложение с полом `>= 0 ₽` (`D122`):**
   - флаги `showcaseButtonEnabled` и `showcaseButtonOrder` (`0..99`) на версиях `price_rule_versions` исключительно с `kind = 'DISCOUNT'` (админ жёстко задаёт точные названия кнопок — *«Скидка пенсионерам»*, *«Скидка мастера»* и т.д. — и их фиксированный/процентный размер; мастер не может вводить произвольную сумму скидки);
   - свободное сложение любых показательных скидок админа, реферальной скидки друга и списания бонусных рублей в `calculatePricingV2` **без ограничений матрицы совместимости** и даже при `masterMarkupBps = 0`, с математическим полом итоговой суммы `>= 0 ₽` (`floorClampedMinor` фиксируется в раскладке для CRM).
4. **Настройки двухрежимной реферальной программы и «семейного лайфхака» (`D123`):**
   - поля городской политики в `pricing_policy_versions`: `referralEnabled`, переключатель режима `referralRewardMode` (`'BONUS_WALLET' | 'CASHBACK_PAYOUT'`), мгновенная скидка другу (`referralFriendDiscountMinor`), награда пригласившему (`referralReferrerRewardMinor`) и правило при полном совпадении адреса (`referralSameAddressPolicy`);
   - чистая функция `buildReferralPolicySnapshot(policy)` для снятия неизменяемого снимка обещанных условий в момент подачи заявки другом (`P13`), чтобы переключение режима в админке никогда не меняло уже выданные обещания и не сжигало накопленные бонусные рубли.
5. **Обновление OpenAPI 3.1 (`@fixlevelup/p03-contracts/p04`) и CRM-вкладок P04 (`apps/web/app/crm/access/p04/`):**
   - формы и карточки просмотра работ (`company-fields.tsx`), правил скидок (`city-forms.tsx`, `city.tsx`) и городской ценовой политики (`city-forms.tsx`, `city.tsx`, `city-wires.ts`, включая живой калькулятор-предпросмотр округления позиций для админа).

### 1.2. Что строго НЕ входит в `P04-EXT`

- Таблицы и маршруты смет, блокировки предвизитного `%` после первого показа (`markupLockedAt`), согласования и ревизий смет (`P11A`, `P11B`).
- Маршруты чтения витрины скидок/прайса для роли `TECHNICIAN` (мастер не получает `pricing.read` по `021` `p04_guard_role_grant` — проекция сметы/кнопок скидок для мастера реализуется в `P10-PWA` / `P11A`).
- Таблицы фактических отчётов, платёжных отметок и списания бонусов при закрытии (`P12`).
- Таблицы электронных гарантийных талонов, `REVISIT_REQUIRED`, клиентских реферальных кодов, кошелька бонусных рублей и задач выплат кешбэка (`P13`).
- Автоматический seed живых цен, процентов наценки, размеров скидок или реферальных сумм при установке БД (`Q06/Q09/Q10/Q15`).
- Изменение исторических миграций `001–045` или поломка контракта `calculatePricing` `version: 1` и профилей БД `S0..S3`.

---

## 2. Функциональные правила четырёх блоков (`D120–D123`)

### 2.1. Гарантия `6–12 мес` (`D120`)

| Сущность | Поля | Бизнес-инвариант |
|---|---|---|
| `catalog_item_versions` (`kind = 'WORK'`) | `complexityTier` (`BASIC \| STANDARD \| COMPLEX \| MAJOR \| null`), `warrantyMode` (`NONE \| MONTHS`), `warrantyMonths` (`1..60 \| null`) | Если `warrantyMode = 'MONTHS'`, срок обязателен (`NOT NULL`, `1..60`). Услуги типа `DIAGNOSTICS`, `PART`, `MATERIAL`, `TRAVEL` всегда имеют `warrantyMode = 'NONE'`, `warrantyMonths = null`, `complexityTier = null` |
| `pricing_policy_versions` (город) | `warrantyMinMonths`, `warrantyMaxMonths` (парные `nullable`, `1 <= min <= max <= 60`) | Определяют коридор ручной корректировки при закрытии заказа (`P12`/`P13`). Если коридор в городе ещё не настроен (`null`), попытка ручной корректировки срока гарантии завершается отказом `WARRANTY_POLICY_NOT_CONFIGURED` |

**Правило автоматического подбора и корректировки (`resolveOrderWarranty`):**
1. На вход подаются выполненные позиции заказа (из каталога с их версиями), политика города и опциональный ручной `overrideMonths` (от мастера или менеджера с обязательной причиной при изменении).
2. Если среди выполненных позиций нет ни одной работы (`WORK`) с `warrantyMode = 'MONTHS'` (например, выполнена только диагностика) — авто-срок равен `0` мес (`hasWarranty = false`).
3. Иначе `autoWarrantyMonths = max(item.warrantyMonths)` по всем выполненным работам заказа (ориентир по самой сложной работе).
4. Если задан `overrideMonths`:
   - проверяется, что городской коридор настроен (`warrantyMinMonths !== null && warrantyMaxMonths !== null`);
   - для заказа с работами `overrideMonths` обязан лежать в `[warrantyMinMonths, warrantyMaxMonths]` (выход за коридор → отказ `WARRANTY_OUT_OF_RANGE`);
   - если в заказе не было ремонтных работ (только диагностика), ручная выдача гарантии `> 0` запрещена (`WARRANTY_NOT_APPLICABLE_WITHOUT_WORK`).

### 2.2. Скрытая предвизитная наценка и округление каждого подпункта (`D121`)

1. В карточке ценовой политики города админ задаёт:
   - **Потолок наценки мастера (`maxMasterMarkupBps`):** от `0` (`0%`, функция выключена) до `10000` (`100%`), например `3000` (`30%`).
   - **Шаг красивого округления позиций (`itemRoundingStepMinor`):** выбирается из закрытого набора (`1` коп., `1 ₽`, `5 ₽`, `10 ₽`, `50 ₽`, `100 ₽`, `500 ₽`).
2. При расчёте сметы (`calculatePricingV2`):
   - `masterMarkupBps` валидируется против `0 <= masterMarkupBps <= policy.maxMasterMarkupBps` (превышение → `MASTER_MARKUP_EXCEEDS_LIMIT`).
   - Наценка применяется ко **всем позициям чека целиком** (`WORK`, `MATERIAL`, `PART`, `DIAGNOSTICS`, `TRAVEL`).
   - **Каждая позиция отдельно** округляется до кратного `itemRoundingStepMinor` по режиму `policy.roundingMode` (`HALF_UP` или `DOWN`); нулевые позиции (`0 ₽`) остаются ровно `0 ₽`.
   - **Пример (`HALF_UP`, наценка `15%` = `1500` bps, шаг `50 ₽` = `5000` коп.):**
     - Работа «Замена ТЭНа»: база `1 500 ₽` → с наценкой `1 725 ₽` → округлено до `1 750 ₽` (`roundingDeltaMinor = "2500"`);
     - Запчасть «ТЭН»: база `1 200 ₽` → с наценкой `1 380 ₽` → округлено до `1 400 ₽` (`roundingDeltaMinor = "2000"`);
     - Клиент в смете видит ровные цены `1 750 ₽` и `1 400 ₽`, итого `3 150 ₽` — без дробных рублей и без раскрытия базы/процента.
     - В CRM сохраняется полная цепочка: база `2 700 ₽` → наценка `+405 ₽` → округление `+45 ₽` → смета `3 150 ₽`.
3. **Замок ЗоЗПП (контракт для `P11A`):** `PricingInputV2` сохраняет штатный `context: PricingInput['context']` без дублирования состояния сметы; серверный замок запрета повышения `masterMarkupBps` после первого показа сметы (`markupLockedAt`) обеспечивается агрегатом сметы в `P11A`, а движок `P04-EXT` гарантирует полную детерминированность и криптографическую печать раскладки (`codec version: 2`, SHA-256).

### 2.3. Показательные кнопки скидок и свободное сложение (`D122`)

1. В городской версии правила `PriceRule` с `kind = 'DISCOUNT'` админ может включить чекбокс **«Показывать мастером как кнопку скидки при клиенте»** (`showcaseButtonEnabled = true`) и задать порядок `showcaseButtonOrder` (`0..99`).
2. Административный/менеджерский маршрут `GET /api/v1/pricing/cities/{cityId}/rules?showcaseOnly=true` (право `pricing.read`: `SYSTEM ADMIN`, `SYSTEM MANAGER`, `CUSTOM` в city scope; роль `TECHNICIAN` не получает `pricing.read` по `021` — мастер в `P10-PWA`/`P11A` будет получать кнопки скидок через technician-scoped проекцию своей назначенной заявки) возвращает активные кнопки скидок города с расширением `activeShowcase` (название `title`, метод `FIXED`/`RATE`, размер, `showcaseButtonOrder`).
3. При расчёте в `calculatePricingV2`:
   - показательные скидки админа (`showcaseButtonEnabled = true`) применяются поверх `presentedMinor` (чтобы перечёркивалась именно сумма показанной сметы!) и **не требуют** записей в `price_rule_compatibilities` для сложения между собой, с временными/экспресс-надбавками, с `referralDiscountMinor` и с `bonusWalletRedeemMinor`;
   - скидки работают свободно даже при `masterMarkupBps = 0`;
   - если сумма всех скидок и списанных бонусов превышает сумму сметы, итоговый чек ограничивается полом **`0 ₽`** (`totalMinor = "0"`, разница фиксируется в `floorClampedMinor` для финансового учёта CRM), а ошибка `NEGATIVE_TOTAL` в `v2` не выбрасывается.
   - Для прочих ручных корректировок (`SURCHARGE` или не-показательных `DISCOUNT`) сохраняется прежняя модель авторизации через `PricingEvidence`.

### 2.4. Двухрежимная реферальная программа и «семейный лайфхак» (`D123`)

В карточке ценовой политики города (`pricing_policy_versions`) админ управляет единым блоком **«Реферальная программа»**:

| Поле | Значения | Поведение |
|---|---|---|
| `referralEnabled` | `boolean` (по умолчанию `false`) | Включает/выключает выдачу новых реферальных обещаний в городе (накопленные ранее бонусы клиентов никогда не сгорают) |
| `referralRewardMode` | `'BONUS_WALLET'` \| `'CASHBACK_PAYOUT'` | Переключатель режима награды пригласившего: «Копилка бонусных рублей» или «Живой кешбэк» (задача менеджеру) |
| `referralFriendDiscountMinor` | `bigint >= 0` | Мгновенная скидка другу на его первый ремонт (в копейках) |
| `referralReferrerRewardMinor` | `bigint >= 0` | Размер награды пригласившему (в копейках — бонусные рубли или сумма выплаты) после закрытия и полной оплаты заказа друга |
| `referralSameAddressPolicy` | `'WALLET_FREE_CASHBACK_REVIEW'` (по умолчанию) \| `'ALLOW_BOTH'` \| `'FORCE_WALLET_ON_MATCH'` | Правило при полном совпадении адреса (`улица + дом + квартира`): входная скидка другу **не блокируется ни при каком значении**; при `'WALLET_FREE_CASHBACK_REVIEW'` в `BONUS_WALLET` баллы начисляются свободно, а в `CASHBACK_PAYOUT` задача в CRM подсвечивается плашкой *«Совпадение адреса с пригласившим»* с правом менеджера начислить баллами вместо денег |

`buildReferralPolicySnapshot(policy)` формирует неизменяемый канонический снимок (`policyVersionId`, `cityId`, `currency`, `rewardMode`, `friendDiscountMinor`, `referrerRewardMinor`, `sameAddressPolicy`, `snapshotSha256`), который `P13` сохраняет в момент подачи заявки другом.

---

## 3. Изменения в админке CRM (`apps/web/app/crm/access/p04/`)

1. **Вкладка «Каталог» (`company-fields.tsx` → `ItemFields` / `itemPublication` / `ItemSnapshot`):**
   - для `kind === 'WORK'` добавляются поля «Уровень сложности» (`complexityTier`) и «Базовая гарантия» (`warrantyMode`: *Без гарантии* / *Месяцы* + ввод `warrantyMonths`);
   - для прочих `kind` (`DIAGNOSTICS`, `PART`, `MATERIAL`, `TRAVEL`) поля скрыты и **не включаются** в объект `itemPublication()` (сохраняя 100% обратную совместимость с `apps/web/tests/p0404-company.test.ts`!).
2. **Вкладка «Цены города → Правила» (`city-forms.tsx` → `RuleForm`, `city.tsx` → `RuleStream`, `city-wires.ts` → `ruleFields`):**
   - в `RuleForm` для `kind === 'DISCOUNT'` добавляется переключатель «Кнопка показательной скидки для мастера» (`showcaseButtonEnabled`) и числовое поле «Порядок кнопки» (`showcaseButtonOrder`, `0..99`); если поля не трогались и равны дефолтам (`false`/`null`), `ruleFields()` опускает их из тела POST (сохраняя `p0404-catalog.spec.ts`);
   - в `city.tsx` (`RuleStream` detail) отображаются бейдж показательной кнопки и её порядок.
3. **Вкладка «Цены города → Политика» (`city-forms.tsx` → `PolicyForm`, `city.tsx` → `Policy`, `city-wires.ts` → `policyFields`):**
   - секция **«Гарантийный коридор»**: поля «Мин. месяцев» (`warrantyMinMonths`) и «Макс. месяцев» (`warrantyMaxMonths`) с валидацией `min <= max` (оба заполнены или оба пустые);
   - секция **«Наценка мастера и округление сметы»**: поле «Потолок наценки (%)» (шаг ввода `0.5%`, диапазон `0..100%` → точное целое `0..10000` bps без float) + селект «Шаг авто-округления позиций» (`1 коп.`, `1 ₽`, `5 ₽`, `10 ₽`, `50 ₽`, `100 ₽`, `500 ₽`) + **живой предпросмотр примера** через локальную чистую функцию `previewMarkupRounding` в `city-wires.ts` (без импорта из `apps/api/src/`);
   - секция **«Реферальная программа»**: чекбокс активации, радио-переключатель режима (`BONUS_WALLET` / `CASHBACK_PAYOUT`), суммы скидки другу и награды пригласившему (ввод в рублях с точным строковым парсером `rublesToMinor` в `city-wires.ts`) и селект правила совпадения адреса + памятка о сохранности обещаний и несгораемости баллов;
   - все новые поля в `policyFields()` опускаются из отправляемого JSON, когда не заполнены или совпадают со своими OpenAPI-дефолтами (сохраняя строгий `.toEqual` в `p0404-catalog.spec.ts` и `p0404-city.test.ts`);
   - в `city.tsx` (`Policy` detail) отображаются все 9 новых полей опубликованной политики города.

---

## 4. Срезы реализации и приёмка

| Срез | Содержание | Композиция |
|---|---|---|
| **`P04E-1`** | Миграция `046` (строго после `045`, с `IS NOT NULL`-защитой от 3VL), `p046Columns(client)` в `apps/api/src/catalog/columns.ts`, обновление `prisma/schema.prisma`, `legacy-readiness.ts` (перенос пина `045` в `P07_045_CATALOG_PIN` с `absent046ArtifactsSql()` при сохранении `P07_044_CATALOG_PIN` с `absent045ArtifactsSql()` + `absent046ArtifactsSql()`), `p07-profile-catalog.ts` и всех потребителей `P07_HEAD` | `R` + `T` |
| **`P04E-2`** | Pure-движок `calculatePricingV2`, `toClientQuoteProjection`, `resolveOrderWarranty`, `buildReferralPolicySnapshot`, кодек `sealPricingV2`/`verifyPricingSnapshotV2` (`version: 2` + обратная совместимость `version: 1`) | `R` + `T` |
| **`P04E-3`** | Репозитории `catalog/` и `pricing/repository/`, `CatalogErrorCode` (`SCHEMA_UPGRADE_REQUIRED`), HTTP-контроллер `catalog-management/` (`page.ts` с `showcaseOnly`), OpenAPI 3.1 (`p04-openapi.mjs`, `generate-p04.mjs`, `p04-verify.mjs`) | `R` + `T` |
| **`P04E-4`** | Админка CRM `apps/web/app/crm/access/p04/` (`company-fields.tsx`, `city-forms.tsx`, `city.tsx`, `city-wires.ts`, `client.ts`) + юнит- и браузерные тесты | `apps/web` |

### Матрица приёмки

| Проверка | Наблюдаемый результат |
|---|---|
| Гарантия `6–12 мес` (`D120`) | `WORK` сохраняет `complexityTier` и `warrantyMonths`; `DIAGNOSTICS`/`PART`/`MATERIAL`/`TRAVEL` и 3VL-комбинация `warranty_mode = 'MONTHS'` + `warranty_months IS NULL` отвергаются в SQL и API; `resolveOrderWarranty` выбирает `max` среди работ, пропускает ручную правку внутри `[min, max]` и отклоняет выход за границы |
| Наценка и округление (`D121`) | `calculatePricingV2` применяет `masterMarkupBps` ко всем позициям чека, округляет **каждый подпункт** до `itemRoundingStepMinor`, сохраняет `0 ₽` для бесплатных строк, отклоняет `masterMarkupBps > maxMasterMarkupBps`, отдаёт полный след CRM и скрывает базу/наценку в `toClientQuoteProjection` |
| Показательные скидки (`D122`) | Только `DISCOUNT`-правила могут иметь `showcaseButtonEnabled = true` с непустым `showcaseButtonOrder` (`0..99`); `GET /api/v1/pricing/cities/{cityId}/rules?showcaseOnly=true` возвращает отсортированную витрину кнопок под `pricing.read`; несколько кнопок скидок + `referralDiscountMinor` + `bonusWalletRedeemMinor` складываются свободно даже при `masterMarkupBps = 0` с полом `totalMinor >= 0` и фиксацией `floorClampedMinor` |
| Реферальные настройки (`D123`) | Переключатель `BONUS_WALLET` / `CASHBACK_PAYOUT`, суммы и правило совпадения адреса публикуются в новой версии политики; `buildReferralPolicySnapshot` выдаёт детерминированный SHA-256 снимок; включение с нулевыми суммами отвергается |
| Обратная совместимость и релиз `R` | Все существующие тесты `P04-01..04` (`calculatePricing` v1, `codec` v1, `S0..S3`/`044`/`045` pre-`046` fallback, `p0404-company.test.ts`) и release-барьер `p05-release-composition.test.ts` проходят без единого ослабления; `p04-verify.mjs` подтверждает соответствие OpenAPI и сгенерированного клиента |
| Миграция `046` и профили БД | Чистая установка `001..046`, upgrade `045 → 046`, `pg_dump --format=custom` → `pg_restore`, поколоночные `INSERT`-гранты `fixlevelup_runtime` (при сохранённом табличном `SELECT` из `019`/`020` и без табличных `INSERT`/`UPDATE`/`DELETE`), пины `legacy-readiness.ts` и `inventory-check.mjs` зелёные |

### Команды верификации

```powershell
corepack pnpm run build
node packages/p03-contracts/p04-verify.mjs
corepack pnpm run db:test-migrations
corepack pnpm run db:test-constraints
node infra/p0305-browser-smoke/inventory-check.mjs
$env:FIXLEVELUP_BOOTSTRAP_ISOLATED_DB_TESTS='1'; $env:FIXLEVELUP_SYNTHETIC_ORCHESTRATOR='1'; corepack pnpm exec vitest run apps/api/tests/catalog-p0401-*.test.ts apps/api/tests/pricing-p0402-*.test.ts apps/api/tests/pricing-p0404-columns.test.ts apps/api/tests/p0403-*.test.ts apps/api/tests/p0404-*.test.ts apps/api/tests/p04-ext-*.test.ts apps/api/tests/p05-release-composition.test.ts apps/api/tests/p05-migration-history-integrity.test.ts apps/api/tests/p07-profile-db.test.ts apps/api/tests/p07-upgrade-db.test.ts apps/api/tests/p07-06-migrations-db.test.ts apps/api/tests/p07-044-migrations-db.test.ts apps/api/tests/p07-store-migrations-db.test.ts apps/api/tests/p07-store-upgrade-db.test.ts apps/api/tests/p07-store-t-entry.test.ts apps/api/tests/p07-adapter-permissions-db.test.ts apps/web/tests/p0404-*.test.ts apps/web/tests/p04-ext-*.test.ts
```

Результат засчитывается строго при `--skipped 0` и прохождении `p04-verify.mjs`.
