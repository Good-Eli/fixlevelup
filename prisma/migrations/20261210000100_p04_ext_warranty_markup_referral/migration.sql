-- 046 · 20261210000100_p04_ext_warranty_markup_referral
-- P04-EXT (docs/P04-EXT-CONTRACT.md §1):
--   - D120: complexity_tier, warranty_mode, warranty_months on catalog_item_versions;
--           warranty_min_months, warranty_max_months on pricing_policy_versions
--   - D121: max_master_markup_bps, item_rounding_step_minor on pricing_policy_versions
--   - D122: showcase_button_enabled, showcase_button_order on price_rule_versions
--   - D123: referral_enabled, referral_reward_mode, referral_friend_discount_minor,
--           referral_referrer_reward_minor, referral_same_address_policy on pricing_policy_versions
--   - Per-column INSERT grants to fixlevelup_runtime (table SELECT inherited from 019/020)
BEGIN;
SET LOCAL search_path = pg_catalog;

-- ---------------------------------------------------------------------------
-- 1.1 foundation.catalog_item_versions (D120)
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 1.2 foundation.price_rule_versions (D122)
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 1.3 foundation.pricing_policy_versions (D120, D121, D123)
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 1.4 Per-column INSERT grants to fixlevelup_runtime
-- ---------------------------------------------------------------------------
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

COMMIT;
