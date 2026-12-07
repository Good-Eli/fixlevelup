# P04-EXT — инженерный контракт реализации (`046`, pure-движок `v2`, OpenAPI, CRM UI)

**Редакция 1.4 · 06.12.2026 (статус актуализирован `07.12.2026`: документация принята владельцем `06.12.2026`; реализация и миграция `046` приняты владельцем в изолированном контуре 07.12.2026 и находятся в рабочем дереве; прошёл все раунды кодового zero-trust и adversarial-аудита с итоговым `VERDICT: PASS`; добавлено опускание дефолтных `P04-EXT`-ключей в `ruleFields()`/`policyFields()` под `p0404-catalog.spec.ts`, и специфицированы `effectiveOrder`, квалифицированные `v.showcase_button_order`/`e.id` в `pageSQL()` и активный join `price_rule_periods` с `effectiveNow('p')` для `showcaseOnly=true`).** Документ определяет точный инженерный контракт этапа `P04-EXT`: миграцию `046` (`20261210000100_p04_ext_warranty_markup_referral`), детектор колонок `p046Columns`, pure-движок `calculatePricingV2` / `resolveOrderWarranty` / `buildReferralPolicySnapshot`, кодек `version: 2`, расширение OpenAPI 3.1 (`@fixlevelup/p03-contracts/p04`), серверные маршруты `catalog-management/` и формы CRM UI в `apps/web/app/crm/access/p04/`.

[Аудит и приёмка](SUBTASKS-EVIDENCE.md#acceptance-staff-pwa-core-p04-ext).

**Связанные документы:** [Спецификация P04-EXT](P04-EXT-SPEC.md) · [План разворота 06.12.2026](PRODUCT-PIVOT-2026-12.md) · [P04-01-CONTRACT](P04-01-CONTRACT.md) · [P04-02-CONTRACT](P04-02-CONTRACT.md) · [P04-03-CONTRACT](P04-03-CONTRACT.md) · [STAFF-PWA-CORE-CONTRACT](STAFF-PWA-CORE-CONTRACT.md)

---

## 0. Решения владельца и место в цепочке миграций

| ID | Решение | Где применено |
|---|---|---|
| **D120** | Базовый срок гарантии (`6–12 мес`) и сложность работ в каталоге + городской коридор ручной правки (`min..max`) + автоподбор по самой сложной работе | §1.1, §3.3, §4, §5 |
| **D121** | Скрытый предвизитный `%` наценки мастера (`0 .. maxMasterMarkupBps`) на весь чек целиком + авто-округление каждого подпункта до шага админа + полная прозрачность раскладки в CRM | §1.3, §3.1, §3.2, §4, §5 |
| **D122** | Жёсткий справочник кнопок показательных скидок админа (`DISCOUNT`) + свободное сложение любых скидок и реферальных бонусов даже при `0%` наценки с полом `>= 0 ₽` | §1.2, §3.1, §4, §5 |
| **D123** | Двухрежимная реферальная программа (`BONUS_WALLET` / `CASHBACK_PAYOUT`), суммы другу и пригласившему, правило совпадения адреса («семейный лайфхак») и неизменяемый снимок при подаче заявки | §1.3, §3.4, §4, §5 |

**Цепочка физических миграций и пререквизит:**
- Закоммиченная база: `044` (`20261208000100_p07_channel_adapter_runtime`).
- **Пререквизит перед `046`:** миграция **`045`** этапа [`STAFF-PWA-CORE`](STAFF-PWA-CORE-CONTRACT.md) (`20261209000100_staff_pwa_core`, уже создана в рабочем дереве без коммита).
- Настоящий этап (в рабочем дереве без коммита): **`046`** (`20261210000100_p04_ext_warranty_markup_referral`).
- Следующая плановая миграция (`P07-VK-ACTIVE`, код не начат): **`047`** (`20261211000100_p07_vk_active_unblock`).
- Поскольку `catalog/`, `pricing/` и `catalog-management/` входят в **релизную композицию `R`** (`apps/api/src/app.module.ts`), все изменения `P04-EXT` компилируются в `dist/` и сохраняют обратную совместимость с БД без миграции `046` (`S0` `001..021`, `S3` `001..024`, `044`, `045`).

---

## 1. Миграция `046` (`20261210000100_p04_ext_warranty_markup_referral`)

Все условные `CHECK`-ограничения ниже содержат явные предикаты `IS NOT NULL` на непустых ветках, чтобы исключить принятие `UNKNOWN` в 3-значной логике PostgreSQL (3VL).

### 1.1. Расширение `foundation.catalog_item_versions` (`D120`)

```sql
ALTER TABLE foundation.catalog_item_versions
    ADD COLUMN complexity_tier varchar(16),
    ADD COLUMN warranty_mode varchar(16) NOT NULL DEFAULT 'NONE',
    ADD COLUMN warranty_months integer,
    ADD CONSTRAINT catalog_item_versions_complexity_tier_check
        CHECK (
            complexity_tier IS NULL
            OR (kind = 'WORK' AND complexity_tier IN ('BASIC', 'STANDARD', 'COMPLEX', 'MAJOR'))
        ),
    ADD CONSTRAINT catalog_item_versions_warranty_check
        CHECK (
            (warranty_mode = 'NONE' AND warranty_months IS NULL)
            OR (warranty_mode = 'MONTHS'
                AND kind = 'WORK'
                AND warranty_months IS NOT NULL
                AND warranty_months BETWEEN 1 AND 60)
        );
```

### 1.2. Расширение `foundation.price_rule_versions` (`D122`)

```sql
ALTER TABLE foundation.price_rule_versions
    ADD COLUMN showcase_button_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN showcase_button_order integer,
    ADD CONSTRAINT price_rule_versions_showcase_button_check
        CHECK (
            (NOT showcase_button_enabled AND showcase_button_order IS NULL)
            OR (showcase_button_enabled
                AND kind = 'DISCOUNT'
                AND showcase_button_order IS NOT NULL
                AND showcase_button_order BETWEEN 0 AND 99)
        );
```

### 1.3. Расширение `foundation.pricing_policy_versions` (`D120`, `D121`, `D123`)

```sql
ALTER TABLE foundation.pricing_policy_versions
    ADD COLUMN warranty_min_months integer,
    ADD COLUMN warranty_max_months integer,
    ADD COLUMN max_master_markup_bps integer NOT NULL DEFAULT 0,
    ADD COLUMN item_rounding_step_minor bigint NOT NULL DEFAULT 1,
    ADD COLUMN referral_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN referral_reward_mode varchar(24) NOT NULL DEFAULT 'BONUS_WALLET',
    ADD COLUMN referral_friend_discount_minor bigint NOT NULL DEFAULT 0,
    ADD COLUMN referral_referrer_reward_minor bigint NOT NULL DEFAULT 0,
    ADD COLUMN referral_same_address_policy varchar(32) NOT NULL DEFAULT 'WALLET_FREE_CASHBACK_REVIEW',
    ADD CONSTRAINT pricing_policy_versions_warranty_corridor_check
        CHECK (
            (warranty_min_months IS NULL AND warranty_max_months IS NULL)
            OR (warranty_min_months IS NOT NULL
                AND warranty_max_months IS NOT NULL
                AND warranty_min_months BETWEEN 1 AND 60
                AND warranty_max_months BETWEEN warranty_min_months AND 60)
        ),
    ADD CONSTRAINT pricing_policy_versions_master_markup_check
        CHECK (max_master_markup_bps BETWEEN 0 AND 10000),
    ADD CONSTRAINT pricing_policy_versions_item_rounding_step_check
        CHECK (item_rounding_step_minor IN (1, 100, 500, 1000, 5000, 10000, 50000)),
    ADD CONSTRAINT pricing_policy_versions_referral_mode_check
        CHECK (referral_reward_mode IN ('BONUS_WALLET', 'CASHBACK_PAYOUT')),
    ADD CONSTRAINT pricing_policy_versions_referral_amounts_check
        CHECK (
            referral_friend_discount_minor >= 0
            AND referral_referrer_reward_minor >= 0
            AND (NOT referral_enabled
                 OR referral_friend_discount_minor > 0
                 OR referral_referrer_reward_minor > 0)
        ),
    ADD CONSTRAINT pricing_policy_versions_referral_address_policy_check
        CHECK (referral_same_address_policy IN (
            'WALLET_FREE_CASHBACK_REVIEW',
            'ALLOW_BOTH',
            'FORCE_WALLET_ON_MATCH'
        ));
```

### 1.4. Поколоночные `INSERT`-гранты `fixlevelup_runtime` и полный реестр пинов `046`

По точному образцу миграции `044` (табличный `SELECT` на таблицах `P04` выдан в `019`/`020`; табличные `INSERT`/`UPDATE`/`DELETE` запрещены):

```sql
GRANT INSERT (complexity_tier, warranty_mode, warranty_months)
    ON foundation.catalog_item_versions TO fixlevelup_runtime;

GRANT INSERT (showcase_button_enabled, showcase_button_order)
    ON foundation.price_rule_versions TO fixlevelup_runtime;

GRANT INSERT (
    warranty_min_months,
    warranty_max_months,
    max_master_markup_bps,
    item_rounding_step_minor,
    referral_enabled,
    referral_reward_mode,
    referral_friend_discount_minor,
    referral_referrer_reward_minor,
    referral_same_address_policy
) ON foundation.pricing_policy_versions TO fixlevelup_runtime;
```

`foundation.p04_command_receipts` (`CHECK` из 37 операций) **не изменяется**, так как все новые поля публикуются через существующие операции (`itemPublish`, `ruleVersionPublish`, `ruleVersionReplace`, `policyPublish`, `policyReplace`).

**Полный перечень файлов, обновляемых синхронно с миграцией `046`:**
1. `prisma/schema.prisma` (новые поля в `CatalogItemVersion`, `PriceRuleVersion`, `PricingPolicyVersion`);
2. `apps/api/src/infrastructure/database/legacy-readiness.ts` (`measureCatalogManagement()`):
   - поскольку `045` (`STAFF-PWA-CORE`) уже перенёс отпечаток `044` (`'5682cbec...'`) в `P07_044_CATALOG_PIN` (`absent045ArtifactsSql()`) и обновил `P07_CATALOG_PIN` под `045`, миграция `046` переносит отпечаток `045` в **`P07_045_CATALOG_PIN`** с предикатом **`absent046ArtifactsSql()`** (уточняя условие `P07_044_CATALOG_PIN` на `absent045ArtifactsSql() AND absent046ArtifactsSql()`), а `P07_CATALOG_PIN` обновляется на новый SHA-256 отпечаток схемы `046` (с сохранением всех прежних пинов `S3_CATALOG_PIN`, `P07_035_CATALOG_PIN`, `P07_043_CATALOG_PIN`, `P07_044_CATALOG_PIN`, `P07_045_CATALOG_PIN`);
3. `apps/api/src/infrastructure/database/p07-profile-catalog.ts` (`P07_HEAD`, `P07_MIGRATIONS`, пин `046`);
4. Потребители `P07_HEAD` / `P07_CATALOG_PIN` / `P07_EXPECTED_MIGRATION_COUNT` / цепочки миграций:
   - `apps/api/tests/auth-db-fixture.ts`
   - `infra/p0305-browser-smoke/launch.mjs` и `infra/p0305-browser-smoke/inventory-check.mjs`
   - `apps/api/tests/p07-profile-db.test.ts`, `p07-upgrade-db.test.ts`, `p07-06-migrations-db.test.ts`, `p07-044-migrations-db.test.ts` (`MIGRATION_044` на `:202, 883` и `expected` на `:992`), `p07-store-migrations-db.test.ts` (`P07_EXPECTED_MIGRATION_COUNT` и индекс `043`), `p07-store-t-entry.test.ts` (строка `:374` — сверка `P07_CATALOG_PIN`), `p07-adapter-permissions-db.test.ts`, `p07-store-upgrade-db.test.ts`
   - `.github/workflows/ci.yml` (обновление счётчика `p06-results.mjs`).

---

## 2. Обратная совместимость (`p046Columns` в `catalog/columns.ts`) и коды отказов

Чтобы **исключить циклическую зависимость** между `apps/api/src/catalog/` и `apps/api/src/pricing/repository/` (поскольку `pricing/repository` уже импортирует из `../../catalog/*`), кэшируемый `WeakMap`-детектор `p046Columns(client)` размещается в **`apps/api/src/catalog/columns.ts`** (и импортируется в `catalog/`, `pricing/repository/` и `catalog-management/`).

```ts
export interface P046Columns {
  readonly itemWarranty: boolean;       // catalog_item_versions.warranty_mode
  readonly ruleShowcase: boolean;       // price_rule_versions.showcase_button_enabled
  readonly policyP04Ext: boolean;       // pricing_policy_versions.max_master_markup_bps
}
```

**Поведение при отсутствии миграции `046` (`false`):**
- **Чтение (`catalog/reads.ts`, `catalog-management/reads.ts` и новая `readPricingInputV2()` в `pricing/repository/reads.ts`):** возвращает дефолты совместимости (`complexityTier: null`, `warrantyMode: 'NONE'`, `warrantyMonths: null`, `showcaseButtonEnabled: false`, `showcaseButtonOrder: null`, `warrantyMinMonths: null`, `warrantyMaxMonths: null`, `maxMasterMarkupBps: 0`, `itemRoundingStepMinor: '1'`, `referralEnabled: false`, `referralRewardMode: 'BONUS_WALLET'`, `referralFriendDiscountMinor: '0'`, `referralReferrerRewardMinor: '0'`, `referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW'`). **Важно:** существующая v1-функция `readPricingInput()` в [`pricing/repository/reads.ts:122-156`](../apps/api/src/pricing/repository/reads.ts#L122) **остаётся без изменений** (возвращает строго `PricingInput` v1 без новых ключей, чтобы `normalizePricingInput()` и `pricing-p0402-db.test.ts` не падали на строгой проверке `record(value, exactKeys)`). Для `P11A`/`P12` рядом добавляется `readPricingInputV2()`, возвращающая `PricingInputV2`.
- **Запись (`catalog/items.ts`, `pricing/repository/mutations.ts`):**
  - если клиент не передал `P04-EXT`-поля или передал значения, совпадающие с дефолтами выше — запись выполняется прежним SQL без обращения к отсутствующим колонкам;
  - если клиент на до-`046` базе пытается передать непустое/недефолтное `P04-EXT`-значение — немедленный fail-closed отказ `new CatalogError('SCHEMA_UPGRADE_REQUIRED')`.
- **Маппинг `SCHEMA_UPGRADE_REQUIRED`:**
  - `'SCHEMA_UPGRADE_REQUIRED'` добавляется в `CatalogErrorCode` ([`apps/api/src/catalog/validation.ts:1-4`](../apps/api/src/catalog/validation.ts#L1));
  - в [`apps/api/src/catalog-management/runner.ts:108-119`](../apps/api/src/catalog-management/runner.ts#L108) `case 'SCHEMA_UPGRADE_REQUIRED':` маппится в `new ConflictException()` (HTTP **`409`**, на проводе через штатный `ProblemFilter` отдаётся `code: 'REQUEST_REJECTED'`, сохраняя 100% совместимость с существующими P04 HTTP-тестами без переписывания `ProblemFilter`).

---

## 3. Pure-движок и кодек (`apps/api/src/pricing/engine/` и `codec/`)

### 3.1. Расширенный расчёт сметы `calculatePricingV2` (`D121–D123`)

Существующая функция `calculatePricing(value)` и `codec version: 1` **не меняются**. В `apps/api/src/pricing/engine/` вводятся типы и детерминированный `BigInt`-движок `calculatePricingV2(value)`:

```ts
export type ItemRoundingStepMinor = '1' | '100' | '500' | '1000' | '5000' | '10000' | '50000';
export type ComplexityTier = 'BASIC' | 'STANDARD' | 'COMPLEX' | 'MAJOR';
export type WarrantyMode = 'NONE' | 'MONTHS';
export type ReferralRewardMode = 'BONUS_WALLET' | 'CASHBACK_PAYOUT';
export type ReferralSameAddressPolicy =
  | 'WALLET_FREE_CASHBACK_REVIEW'
  | 'ALLOW_BOTH'
  | 'FORCE_WALLET_ON_MATCH';

export interface PricingPolicyV2 extends PricingPolicy {
  readonly warrantyMinMonths: number | null;
  readonly warrantyMaxMonths: number | null;
  readonly maxMasterMarkupBps: number;                // 0..10000
  readonly itemRoundingStepMinor: ItemRoundingStepMinor;
  readonly referralEnabled: boolean;
  readonly referralRewardMode: ReferralRewardMode;
  readonly referralFriendDiscountMinor: string;       // bigint >= 0
  readonly referralReferrerRewardMinor: string;       // bigint >= 0
  readonly referralSameAddressPolicy: ReferralSameAddressPolicy;
}

export interface PricingRuleV2 extends PricingRule {
  readonly showcaseButtonEnabled: boolean;
  readonly showcaseButtonOrder: number | null;
}

export interface PricingInputV2 {
  readonly context: PricingInput['context'];
  readonly policy: PricingPolicyV2;
  readonly items: readonly PricingItem[];
  readonly rules: readonly PricingRuleV2[];
  /** Скрытый предвизитный процент мастера (0..policy.maxMasterMarkupBps) */
  readonly masterMarkupBps: number;
  /** ID выбранных мастером кнопок показательных скидок (kind='DISCOUNT', showcaseButtonEnabled=true) */
  readonly showcaseDiscountRuleIds: readonly string[];
  /** Прочие ручные корректировки (SURCHARGE / не-показательные правила — с обязательным evidence) */
  readonly adjustments: readonly PricingAdjustment[];
  readonly evidence: readonly PricingEvidence[];
  /** Мгновенная реферальная скидка друга из неизменяемого снимка заявки (>= 0) */
  readonly referralDiscountMinor: string;
  /** Списание бонусных рублей из «Копилки» клиента (>= 0) */
  readonly bonusWalletRedeemMinor: string;
}

export type PricingRuleComponentV2 = PricingRuleComponent | 'showcaseDiscounts';

export interface PricingItemLineV2 extends PricingItemLine {
  readonly catalogBaseMinor: string;     // база каталога до наценки и шагового округления
  readonly masterMarkupBps: number;      // применённый % наценки (0..10000)
  readonly rawMarkedUpMinor: string;     // после наценки до шагового округления
  readonly roundingDeltaMinor: string;   // signed BigInt.toString(): "2500", "0", "-1500"
  // Унаследовано из PricingItemLine (фиксированные значения для канонического снимка v2):
  // rawNumerator = (BigInt(unitPriceMinor) * quantityInt).toString() (как в v1)
  // denominator  = (10n ** BigInt(scale)).toString() (как в v1)
  // roundedMinor = presentedMinor (после наценки и шагового округления)
  // appliedMinor = presentedMinor
}

export interface PricingRuleLineV2 extends Omit<PricingRuleLine, 'component'> {
  readonly component: PricingRuleComponentV2; // 'showcaseDiscounts' для показательных кнопок D122; 'approvedDiscounts' для не-показательных DISCOUNT
  readonly showcase: boolean;                 // true для показательных кнопок D122
  readonly label: string;                     // title правила (для клиентской проекции скидки)
}

export type PricingLineV2 = PricingItemLineV2 | PricingRuleLineV2;

export interface PricingBreakdownV2 extends PricingBreakdown {
  // Унаследованы из PricingBreakdown (по presentedMinor позиций):
  // travel, diagnostics, works, parts, timeSurcharge, expressSurcharge, approvedSurcharges, approvedDiscounts
  readonly catalogSubtotalMinor: string;
  readonly masterMarkupTotalMinor: string;
  readonly roundingTotalMinor: string;      // signed BigInt.toString()
  readonly presentedSubtotalMinor: string;
  readonly preDiscountSubtotalMinor: string;
  readonly showcaseDiscounts: string;
  readonly referralDiscountMinor: string;
  readonly bonusWalletRedeemMinor: string;
  readonly floorClampedMinor: string;
}

export interface PricingResultV2 {
  readonly input: PricingInputV2;
  readonly lines: readonly PricingLineV2[];
  readonly breakdown: PricingBreakdownV2;
  readonly totalMinor: string;              // гарантированно >= "0"
}
```

**Точный порядок детерминированных вычислений (`BigInt`, без `Number`/float):**

1. **Валидация входа:**
   - `masterMarkupBps` — целое в `[0, 10000]`; если `masterMarkupBps > policy.maxMasterMarkupBps` → `fail('MASTER_MARKUP_EXCEEDS_LIMIT')`.
   - `showcaseDiscountRuleIds` — массив уникальных UUID (дубликат внутри массива → `fail('INVALID_INPUT', 'showcaseDiscountRuleIds')`); каждый ID обязан ссылаться на правило в `rules` с `kind === 'DISCOUNT' && showcaseButtonEnabled === true`, не пересекаться с `adjustments[].ruleId` и проходить проверку применимости `applicable(rule, presentedItems)` — при любом нарушении (отсутствует, не `DISCOUNT`, `showcaseButtonEnabled === false`, дублирует `adjustments`, либо не подходит по `categoryIds`/`minBase`/`maxBase`) выбрасывается **`fail('SHOWCASE_DISCOUNT_NOT_ALLOWED')`**.
   - `referralDiscountMinor >= 0n`, `bonusWalletRedeemMinor >= 0n`.
2. **Ценообразование каждой позиции (`priceItemV2`, применяется ко всему чеку: `WORK`, `MATERIAL`, `PART`, `DIAGNOSTICS`, `TRAVEL`):**
   - `catalogBase = checked(rounded(BigInt(unitPriceMinor) * quantityInt, 10n ** BigInt(scale), policy.roundingMode))`
   - Если `catalogBase === 0n`: `rawMarkedUp = 0n`, `presented = 0n`, `roundingDelta = 0n`.
   - Иначе:
     - `rawMarkedUp = checked(rounded(catalogBase * (10000n + BigInt(masterMarkupBps)), 10000n, policy.roundingMode))`
     - `step = BigInt(policy.itemRoundingStepMinor)`
     - `presented = step === 1n ? rawMarkedUp : checked(rounded(rawMarkedUp, step, policy.roundingMode) * step)`
     - `roundingDelta = presented - rawMarkedUp` (канонический `BigInt.toString()`: `"2500"`, `"0"`, `"-1500"` — без ведущего `+`).
3. **Временные/экспресс-надбавки и прочие ручные `adjustments`:** база считается от `presented` (`appliedMinor`) позиций; приоритеты, `price_rule_compatibilities` и `PricingEvidence` для них работают идентично `v1`.
4. **Показательные кнопки скидок (`showcaseDiscountRuleIds`, `D122`):**
   - сортируются канонически по `(showcaseButtonOrder ASC, ruleId ASC)`;
   - получают `component: 'showcaseDiscounts'`, `showcase: true`, `label: rule.title` (не-показательные `DISCOUNT` из `adjustments` сохраняют `component: 'approvedDiscounts'`, `showcase: false`, полностью исключая двойной учёт!);
   - применяются поверх `presented` подходящих строк **без проверки `price_rule_compatibilities`** и **без `PricingEvidence`**, свободно складываясь между собой, с надбавками, `referralDiscountMinor` и `bonusWalletRedeemMinor` даже при `masterMarkupBps === 0`.
5. **Итог и математический пол `>= 0 ₽`:**
   - `travel`, `diagnostics`, `works`, `parts` суммируют `presented` (`appliedMinor`) позиций; `approvedDiscounts` суммирует **только** строки с `component === 'approvedDiscounts'`; `showcaseDiscounts` суммирует **только** строки с `component === 'showcaseDiscounts'`;
   - `preDiscountSubtotal = travel + diagnostics + works + parts + timeSurcharge + expressSurcharge + approvedSurcharges`
   - `totalDiscounts = approvedDiscounts + showcaseDiscounts + referralDiscount + bonusWalletRedeem`
   - `rawTotal = preDiscountSubtotal - totalDiscounts`
   - `floorClamped = rawTotal < 0n ? -rawTotal : 0n`
   - `total = rawTotal < 0n ? 0n : rawTotal`.

**Клиентская проекция (`toClientQuoteProjection(resultV2)`):**
Возвращает закрытый объект `ClientQuoteProjectionV2`, в котором физически отсутствуют `catalogBaseMinor`, `masterMarkupBps`, `rawMarkedUpMinor`, `roundingDeltaMinor`, `catalogSubtotalMinor`, `masterMarkupTotalMinor`, `roundingTotalMinor`. Содержит только позиции с `presentedMinor`, `preDiscountSubtotalMinor` (перечёркнутая сумма), именованные скидки (`label`, `amountMinor`, `kind`), `totalSavingsMinor` (`preDiscountSubtotalMinor - totalMinor`) и `totalMinor`.

### 3.2. Кодек `sealPricingV2` и `verifyPricingSnapshotV2` (`apps/api/src/pricing/codec/index.ts`)

- `sealPricing` / `verifyPricingSnapshot` (`version: 1`) остаются без изменений.
- Добавляются `sealPricingV2(input: PricingInputV2)` (канонический JSON `{ version: 2, input, lines, breakdown, totalMinor }` + SHA-256) и `verifyPricingSnapshotV2(bytes, expectedSha256)` (`timingSafeEqual`, строгий парсинг без дубликатов ключей и полный перерасчёт через `calculatePricingV2`).

### 3.3. Расчёт и валидация срока гарантии (`resolveOrderWarranty`, `D120`)

Расположение: `apps/api/src/pricing/engine/warranty.ts` (экспорт из `pricing/engine/index.ts`).

```ts
export interface WarrantyItemInput {
  readonly itemId: string;
  readonly itemVersionId: string;
  readonly kind: 'WORK' | 'PART' | 'MATERIAL' | 'TRAVEL' | 'DIAGNOSTICS';
  readonly complexityTier: ComplexityTier | null;
  readonly warrantyMode: WarrantyMode;
  readonly warrantyMonths: number | null;
}

export interface OrderWarrantyInput {
  readonly policy: Pick<PricingPolicyV2, 'id' | 'warrantyMinMonths' | 'warrantyMaxMonths'>;
  readonly completedItems: readonly WarrantyItemInput[];
  readonly overrideMonths?: number | null;
  readonly overrideActorRole?: 'TECHNICIAN' | 'MANAGER' | 'ADMIN' | null;
  readonly overrideReason?: string | null;
}

export interface OrderWarrantyResult {
  readonly hasWarranty: boolean;
  readonly autoWarrantyMonths: number;
  readonly finalWarrantyMonths: number;
  readonly sourceItemVersionId: string | null;
  readonly overridden: boolean;
  readonly corridorMinMonths: number | null;
  readonly corridorMaxMonths: number | null;
}
```

- Нормализация и валидация опционального входа: `const overrideMonths = input.overrideMonths ?? null;`; если `overrideMonths !== null`, проверяется `Number.isSafeInteger(overrideMonths) && !Object.is(overrideMonths, -0) && overrideMonths >= 0 && overrideMonths <= 60` (иначе `fail('INVALID_INPUT', 'overrideMonths')`, исключая дробные вроде `6.5`).
- Выбираются `completedItems` с `kind === 'WORK' && warrantyMode === 'MONTHS' && warrantyMonths !== null`.
- При пустом множестве → `autoWarrantyMonths = 0`; если `overrideMonths !== null && overrideMonths !== 0` → `fail('WARRANTY_NOT_APPLICABLE_WITHOUT_WORK')`.
- Иначе `autoWarrantyMonths = max(warrantyMonths)` (при равенстве — минимальный `itemVersionId` лексикографически).
- При `overrideMonths !== null && overrideMonths !== autoWarrantyMonths`: требуется `overrideReason` (`1..500` симв. после `.trim()` → иначе `INVALID_INPUT`), настроенный коридор (`warrantyMinMonths !== null && warrantyMaxMonths !== null` → иначе `WARRANTY_POLICY_NOT_CONFIGURED`) и попадание `warrantyMinMonths <= overrideMonths <= warrantyMaxMonths` (→ иначе `WARRANTY_OUT_OF_RANGE`).

### 3.4. Снимок реферальной политики (`buildReferralPolicySnapshot`, `D123`)

Расположение: `apps/api/src/pricing/engine/referral.ts` (экспорт из `pricing/engine/index.ts`). При `policy.referralEnabled === false` возвращает `null`; иначе возвращает канонический объект `{ schemaVersion: 1, policyVersionId, cityId, currency, rewardMode, friendDiscountMinor, referrerRewardMinor, sameAddressPolicy, snapshotSha256 }` с SHA-256 через `canonicalPricingJson`.

### 3.5. Новые коды ошибок `PricingErrorCode` (для pure-движка и будущих `P11A`/`P12`)

В [`apps/api/src/pricing/engine/contracts.ts`](../apps/api/src/pricing/engine/contracts.ts) аддитивно добавляются коды (сам `CatalogManagementController` `PricingError` не маппит; рекомендованные HTTP-статусы ниже предназначены для downstream-контроллеров `P11A`/`P12`):
- `'MASTER_MARKUP_EXCEEDS_LIMIT'` → `409`
- `'SHOWCASE_DISCOUNT_NOT_ALLOWED'` → `409`
- `'WARRANTY_POLICY_NOT_CONFIGURED'` → `409`
- `'WARRANTY_OUT_OF_RANGE'` → `400`
- `'WARRANTY_NOT_APPLICABLE_WITHOUT_WORK'` → `409`

---

## 4. OpenAPI 3.1, генератор и HTTP-контракт (`packages/p03-contracts/p04-openapi.mjs`)

Ни один существующий URL не переименовывается. Детальные поля добавляются в схемы `Get` (`ItemVersionData`, `RuleVersionGetData`, `PolicyGetData`) и опциональное поле `activeShowcase?` — в `CityRulesData` (для `GET /pricing/cities/{cityId}/rules?showcaseOnly=true`, так как `controller.ts:34` валидирует ответ через `decodeP04Data` с `additionalProperties: false`); прочие сводные списочные схемы (`ItemVersionsData`, `RuleVersionListData`, `PolicyListData`) сохраняются без изменений.

### 4.1. `POST /api/v1/catalog/items/{id}/versions` (`itemPublish`, COMPANY, `catalog.manage`)
*(Маршрут `POST /api/v1/catalog/items` [`itemCreate`] создаёт только идентичность `{ code, kind, unit, categoryId }` и не изменяется.)*
- В `p04-openapi.mjs`: вариант `WORK` отделяется от `DIAGNOSTICS` в `oneOf` по дискриминатору `kind` (сохраняя однозначное `filter(...).length === 1` в `generate-p04.mjs:86`);
- Для `kind === 'WORK'` добавляются опциональные поля:
  - `complexityTier?: 'BASIC' | 'STANDARD' | 'COMPLEX' | 'MAJOR' | null`
  - `warrantyMode?: 'NONE' | 'MONTHS'` (default `'NONE'`)
  - `warrantyMonths?: number | null` (целое `1..60`, обязательно при `warrantyMode === 'MONTHS'`, запрещено при `'NONE'`);
- Для `DIAGNOSTICS`/`PART`/`MATERIAL`/`TRAVEL` эти поля не входят в схему входа (`commands.ts` `copyBody` выполняет kind-aware нормализацию и **не подставляет** `warranty*`/`complexityTier` в non-`WORK` тела до `decodeP04Body`!).
- Выход (`ItemVersionData` в `GET /api/v1/catalog/items/{id}/versions/{versionId}`): содержит `complexityTier`, `warrantyMode`, `warrantyMonths` (опциональные в OpenAPI либо с синхронным обновлением фикстур `p04-verify.mjs`).

### 4.2. `POST /api/v1/pricing/cities/{cityId}/rules/{ruleId}/versions` / `.../replace` и `GET /api/v1/pricing/cities/{cityId}/rules` (CITY)
- В `p04-openapi.mjs`: вариант `DISCOUNT` отделяется от `EXPRESS`/`SURCHARGE` в `oneOf` по дискриминатору `kind`;
- Для `kind === 'DISCOUNT'` на вход добавляются опциональные поля:
  - `showcaseButtonEnabled?: boolean` (default `false`)
  - `showcaseButtonOrder?: number | null` (`0..99`, обязательно при `showcaseButtonEnabled === true`, `null` при `false`);
- `commands.ts` `copyBody` не подставляет `showcaseButton*` в non-`DISCOUNT` правила;
- Выход (`RuleVersionGetData`): содержит `showcaseButtonEnabled`, `showcaseButtonOrder`.
- **Чтение витрины скидок города `GET /api/v1/pricing/cities/{cityId}/rules` (право `pricing.read`):**
  - добавляется опциональный query-параметр `showcaseOnly?: 'true' | 'false'` в `p04-openapi.mjs`, `PageOptions` (`showcaseOnly?: boolean`) и `PageQuery` (`showcaseOnly: boolean`) в [`apps/api/src/catalog-management/page.ts`](../apps/api/src/catalog-management/page.ts);
  - внутри `managementPageQuery` `showcaseOnly` включается в хэш `binding` (`page.ts:113`), а в `cursor(token, binding, effectiveOrder)` передаётся **`effectiveOrder = showcaseOnly ? 'showcase' : options.order`** (чтобы на 2-й странице `?showcaseOnly=true&cursor=...` целочисленный курсор `0..99` не отвергался парсером `'code'`), и `discover()` (`reads.ts:377`) передаёт в `selectPage` `order = page.showcaseOnly ? 'showcase' : 'code'`, `key = 'v.showcase_button_order'`, `id = 'e.id'`;
  - при `showcaseOnly !== 'true'` ответ `items[]` сохраняет прежнюю форму `{ id, code, kind }` (100% обратная совместимость);
  - при `showcaseOnly === 'true'`:
    - на pre-`046` БД сначала выполняются штатные `managementPageQuery(...)` и `existingCity(client, cityId, true)` (`400`/`404` fail-closed), и только затем возвращается `{ items: [], pageInfo: { nextCursor: null } }`;
    - на `>= 046` выполняется активный join по образцу [`reads.ts:330-333`](../apps/api/src/catalog-management/reads.ts#L330) и [`pricing/repository/reads.ts:46-49`](../apps/api/src/pricing/repository/reads.ts#L46):
      `foundation.price_rules e` (`e.kind = 'DISCOUNT' AND e.archived_at IS NULL`) `JOIN foundation.price_rule_series s ON (s.city_id, s.rule_id) = ($cityId::uuid, e.id)` `JOIN foundation.price_rule_periods p ON (p.series_id, p.city_id) = (s.id, s.city_id) AND effectiveNow('p')` `JOIN foundation.price_rule_versions v ON (v.id, v.series_id, v.city_id, v.rule_id, v.kind) = (p.version_id, p.series_id, p.city_id, e.id, e.kind) AND v.showcase_button_enabled = true`;
    - в `page.ts` `PageOrder` расширяется значением `'showcase'`: `cursor()` допускает целое `0 <= primary <= 99`, а `pageSQL()` использует `primary = key ?? 'v.showcase_button_order'`, `cast = 'integer'`, `ORDER BY v.showcase_button_order ASC, e.id ASC` и keyset-условие `(v.showcase_button_order, e.id) > ($N::integer, $M::uuid)`; каждый элемент дополнительно несёт `activeShowcase: { versionId, title, method, base, currency, fixedMinor, rateBps, showcaseButtonOrder }`.
  - Доступ остаётся строго `pricing.read` (`SYSTEM ADMIN` / `SYSTEM MANAGER` / `CUSTOM` по `021`); мастер в `P10-PWA`/`P11A` получает кнопки через technician-scoped проекцию заявки, без выдачи `pricing.read`.

### 4.3. `POST /api/v1/pricing/cities/{cityId}/policy-versions` и `.../replace` (CITY, `pricing.manage`)
- Вход (опциональные поля с безопасными дефолтами):
  - `warrantyMinMonths?: number | null`, `warrantyMaxMonths?: number | null`
  - `maxMasterMarkupBps?: number` (`0..10000`, default `0`)
  - `itemRoundingStepMinor?: '1' | '100' | '500' | '1000' | '5000' | '10000' | '50000'` (default `'1'`)
  - `referralEnabled?: boolean` (default `false`)
  - `referralRewardMode?: 'BONUS_WALLET' | 'CASHBACK_PAYOUT'` (default `'BONUS_WALLET'`)
  - `referralFriendDiscountMinor?: string` (default `'0'`)
  - `referralReferrerRewardMinor?: string` (default `'0'`)
  - `referralSameAddressPolicy?: 'WALLET_FREE_CASHBACK_REVIEW' | 'ALLOW_BOTH' | 'FORCE_WALLET_ON_MATCH'` (default `'WALLET_FREE_CASHBACK_REVIEW'`)
- Выход (`PolicyGetData`): содержит все 9 полей (с синхронным обновлением `p04-verify.mjs` фикстур).

### 4.4. `generate-p04.mjs` (`refine`) и проверка `p04-verify.mjs`
В [`packages/p03-contracts/generate-p04.mjs:63-81`](../packages/p03-contracts/generate-p04.mjs#L63) расширяются межполевые проверки `refine()` (с использованием штатного хелпера `missing(v)` для защиты от `undefined` и сохранением разбора `const [kind, start] = rule.split('-')`, где `start ∈ {'validFrom', 'at'}` проверяет `validUntil > value[start]`):
- `item-WORK` (отдельный тег без `validUntil`): `value.warrantyMode === 'MONTHS' ? (!missing(value.warrantyMonths) && value.warrantyMonths >= 1 && value.warrantyMonths <= 60) : missing(value.warrantyMonths)`;
- `rule-*` (`'x-p04-refine': \`rule-${start}\`` сохраняется на всех вариантах `ruleBody`, включая `DISCOUNT`, чтобы не отключать проверку `validUntil > validFrom`/`at`; внутри `if (kind === 'rule')` при `value.kind === 'DISCOUNT'` проверяется `value.showcaseButtonEnabled === true ? (!missing(value.showcaseButtonOrder) && value.showcaseButtonOrder >= 0 && value.showcaseButtonOrder <= 99) : missing(value.showcaseButtonOrder)`);
- `policy-*` (`policy-validFrom` / `policy-at`): парность `missing(value.warrantyMinMonths) === missing(value.warrantyMaxMonths)` и при наличии `value.warrantyMinMonths <= value.warrantyMaxMonths`; при `value.referralEnabled === true` требуется `BigInt(value.referralFriendDiscountMinor ?? '0') > 0n || BigInt(value.referralReferrerRewardMinor ?? '0') > 0n` (защита от `SyntaxError` → `HTTP 500` в `commands.ts:63-65` при опущенных опциональных полях!).
После правок запускаются `node packages/p03-contracts/generate-p04.mjs` и `node packages/p03-contracts/p04-verify.mjs`.

---

## 5. Контракт CRM UI (`apps/web/app/crm/access/p04/`)

1. **`company-fields.tsx` (`ItemFields`, `itemPublication`, `ItemSnapshot`):**
   - условный рендер `complexityTier`, `warrantyMode`, `warrantyMonths` только при `kind === 'WORK'`;
   - в `itemPublication()` для не-`WORK` (`DIAGNOSTICS`, `PART`, `MATERIAL`, `TRAVEL`) эти ключи **не добавляются** в возвращаемый объект (полная сохранность `apps/web/tests/p0404-company.test.ts`); для `WORK` поля добавляются при отличии от дефолта (`complexityTier !== null || warrantyMode === 'MONTHS'`).
2. **`city-forms.tsx`, `city.tsx` и `city-wires.ts` (`RuleForm`, `RuleStream`, `PolicyForm`, `Policy`):**
   - `RuleForm`: при `rule.kind === 'DISCOUNT'` рендерит чекбокс `showcaseButtonEnabled` и ввод `showcaseButtonOrder` (`0..99`);
   - `city.tsx` (`RuleStream` detail и `Policy` detail): отображают новые поля скидок, гарантийного коридора, потолка наценки, шага округления и реферальной программы в опубликованных снимках;
   - `city-wires.ts`: добавляются чистые UI-утилиты `rublesToMinor(text)` (точный строковый парсер рублей/копеек в строку `BigInt` без `float`), `percentToBps(text)` (шаг `0.5%`, диапазон `0..100` → `0..10000` bps) и `previewMarkupRounding(baseMinor, markupBps, stepMinor, roundingMode)` (чистая BigInt-формула на стороне `apps/web`, без импорта из `apps/api/src/`); **критично для `p0404-city.test.ts` и браузерного `packages/browser-tooling/tests/p0404-catalog.spec.ts:261-263, 278-280` (где DOM-элементы `<select>`/radio отправляют дефолты в `FormData`, а `expectCommand()` сверяет тело через строгий `.toEqual`):** `ruleFields()` (для `DISCOUNT`) и `policyFields()` обязаны обрабатывать отсутствующие ключи `FormData` без `choice()`-исключений **и опускать все `P04-EXT`-ключи из возвращаемого JSON-объекта, когда значение отсутствует/пусто или равно своему OpenAPI-дефолту** (`showcaseButtonEnabled === false && showcaseButtonOrder === null`; `warrantyMinMonths === null && warrantyMaxMonths === null`, `maxMasterMarkupBps === 0`, `itemRoundingStepMinor === '1'`, `referralEnabled === false`, `referralRewardMode === 'BONUS_WALLET'`, `referralFriendDiscountMinor === '0'`, `referralReferrerRewardMinor === '0'`, `referralSameAddressPolicy === 'WALLET_FREE_CASHBACK_REVIEW'`), по точному образцу `expressThreshold(form)` в [`city-wires.ts:97-106,164-167`](../apps/web/app/crm/access/p04/city-wires.ts#L97);
   - транспорт `client.ts` сохраняет `same-origin`, `no-store`, `X-CSRF-Token`, `Idempotency-Key` и `If-Match: "p04-vN"`.

---

## 6. Матрица тестов и инвариантов

| Тестовый файл | Проверяемые инварианты |
|---|---|
| `apps/api/tests/p04-ext-migrations-db.test.ts` | Чистая установка `001..046`, upgrade `045 → 046`, `pg_dump --format=custom` → `pg_restore`, 3VL-тесты всех `CHECK`-ограничений (`MONTHS` + `NULL`, `showcase=true` + `NULL`, `min=6` + `max=NULL`, non-`WORK` warranty, non-`DISCOUNT` showcase, нулевые реферальные суммы при `referral_enabled=true`), поколоночные `INSERT`-гранты `fixlevelup_runtime` |
| `apps/api/tests/p04-ext-columns-db.test.ts` | `p046Columns(client)` из `catalog/columns.ts` на `S0`/`S3`/`044`/`045` (возвращает `false`, чтение с дефолтами, запись дефолтов проходит, запись ненулевых `P04-EXT`-значений даёт `CatalogError('SCHEMA_UPGRADE_REQUIRED')` → HTTP `409`) и на `046` (возвращает `true`) |
| `apps/api/tests/p04-ext-engine.test.ts` | `calculatePricingV2`: наценка на весь чек + попозиционное округление (`HALF_UP` и `DOWN`, `50 ₽`/`100 ₽`, `0 ₽` не округляется, `roundingDeltaMinor` без `+`), отказ `MASTER_MARKUP_EXCEEDS_LIMIT`, отказ `SHOWCASE_DISCOUNT_NOT_ALLOWED` (не-`DISCOUNT`, `showcase=false`, дубль с `adjustments`, несовпадение `categoryIds`/`minBase`), свободное сложение показательных скидок + `referralDiscountMinor` + `bonusWalletRedeemMinor` при `0%` наценки, пол `0 ₽` + `floorClampedMinor`, `toClientQuoteProjection` без базы и `%`, `sealPricingV2` / `verifyPricingSnapshotV2` |
| `apps/api/tests/p04-ext-warranty-referral.test.ts` | `resolveOrderWarranty` (`max` по сложной работе, `0` для диагностики, ручная правка в коридоре, отказы `WARRANTY_OUT_OF_RANGE` / `WARRANTY_POLICY_NOT_CONFIGURED` / `WARRANTY_NOT_APPLICABLE_WITHOUT_WORK` / `INVALID_INPUT`); `buildReferralPolicySnapshot` (`null` при `false`, детерминированный SHA-256 при `true`) |
| `apps/api/tests/p04-ext-http.test.ts` | Сквозной HTTP-прогон через `CatalogManagementController`: `POST /catalog/items/{id}/versions` с гарантией, `POST .../rules/{ruleId}/versions` с кнопкой скидки, `GET /pricing/cities/{cityId}/rules?showcaseOnly=true` с курсорной пагинацией, политика с наценкой/округлением/рефералкой, идемпотентность, `If-Match`, RBAC (`SYSTEM ADMIN` / `CITY MANAGER`, отказ `TECHNICIAN`) |
| `apps/api/tests/pricing-p0402-engine.test.ts` & `pricing-p0402-codec.test.ts` | 100% регрессионная сохранность `calculatePricing` v1 и `codec` v1 без правки старых утверждений |
| `apps/web/tests/p04-ext-ui.test.ts` & `apps/web/tests/p0404-company.test.ts` | `rublesToMinor`, `percentToBps`, `previewMarkupRounding`, сериализация `ItemFields`/`RuleForm`/`PolicyForm`, рендер `city.tsx` и полная сохранность `p0404-company.test.ts` |
| `apps/api/tests/p05-release-composition.test.ts` | Подтверждение включения `P04-EXT` в релизную сборку `R` без утечки T-only модулей и без циклических импортов `catalog/` ↔ `pricing/` |
