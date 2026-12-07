# P08A — инженерный контракт серверного контура, БД, файлового моста и реферального входа

**Редакция 1.9 · 07.12.2026 · Статус — документация подготовлена к приёмке владельцем (код `P08A` не начат; реализация в изолированной композиции `T`).** Контракт фиксирует миграцию `20261213000100_p08a_referral_intake`, read-контур `apps/api/src/public-site/*`, HTTP-мост файлов `F`-сессии, `channel-links*`, реферальный вход в `RequestIntake` и порт `P09A`. Фронтенд, индексация, граница `R`/`T` и матрица тестов вынесены в [`P08A-UI-CONTRACT.md`](P08A-UI-CONTRACT.md).

[Журнал аудита P08](P08-AUDIT.md) · [План P08](P08-PLAN.md) · [Спецификация P08A](P08A-SPEC.md) · [UI-контракт P08A](P08A-UI-CONTRACT.md) · [Спецификация P08B](P08B-SPEC.md) · [Контракт P08B](P08B-CONTRACT.md) · [STAFF-PWA-CORE-CONTRACT](STAFF-PWA-CORE-CONTRACT.md) · [P04-EXT-CONTRACT](P04-EXT-CONTRACT.md)

---

## 0. Решения владельца и последовательность миграций

| ID / Источник | Решение / инвариант | Раздел |
|---|---|---|
| **D69** | Отказ контактов в `CreatePreliminary` (`422 SEMANTIC`), закрытая классификация `RequestFailure`/`P05Problem` | §3.4 |
| **D112** | Единый выбор канала (`MAX`, `VK`, `TG` выкл.) и ссылка `/request` на `/channels` | §3.3, [`P08A-UI`](P08A-UI-CONTRACT.md) §3 |
| **D114 / D120** | Ориентир цен, бейджи (`expressThresholdMinutes`) и гарантия `046` (`isFinalQuote: false`) | §2.3 |
| **D115–D118** | РФ-локализация (`152-ФЗ`), заморозка `TelegramAuth`, запрет CDN и навязчивого PWA-баннера | [`P08A-UI`](P08A-UI-CONTRACT.md) §1, §3 |
| **D123** | Рефвход, `buildReferralPolicySnapshot` (`046`), анти-самоприглашение `HMAC(E.164)` без утечки ПДн | §1, §2.3, §3.4 |
| **Q02** | Активное `GIVEN` `REQUEST_PROCESSING` до резервации файлов и форм (`409 CONSENT_REQUIRED`) | §3.1, §3.4 |
| **A-03** | Проверка района `districtId` в `coverage/check` (`400 PII_REJECTED` при ПДн) | §3.2 |
| **J-01** | Инженерный гейт готовности `P09A` для слотов в `P08A-03` (`PUBLIC_AVAILABILITY_PORT`) | §3.5 |
| **J-05** | Гейт прототипов `P00-UX` до старта UI (`✅` принят) | [`P08A-UI`](P08A-UI-CONTRACT.md) §1, §2 |
| **ТЗ §4.3 / ADR12 / API.md §3.1** | `503 CONFIGURATION_INCOMPLETE` при сбое `SINGLE_CITY`; отзывы только `https://` `avito.ru` / `www.avito.ru` | §2.2, §2.3 |
| **S3 / m11** | Поколоночные `GRANT` (`fixlevelup_runtime`) и изоляция `R`/`T` до `P08B` | §1.3, [`P08A-UI`](P08A-UI-CONTRACT.md) §4 |

**Порядок миграций (`D130`, [`DECISIONS.md:750`](DECISIONS.md#L750)):** коммит — `044`; дерево — `045` (`staff_pwa_core`), `046` (`p04_ext_warranty_markup_referral`). По правилу строгой монотонности штампов `> P07_HEAD` (`launch.mjs:135`) каноническая последовательность — `P09A` (`20261212000100_p09a_scheduling_availability`) → `P09B` (`20261212000200_p09b_appointments_dispatch`) → **`P08A-01`** (**`20261213000100_p08a_referral_intake`**), а `P07-VK-ACTIVE` при старте после живого `Q22` получает следующий свободный штамп `head + 1` (`20261214000100_p07_vk_active_unblock`, либо `20261211000100` только при старте до `P09A`); при автономном старте `P08A-01` раньше `P09A` последующие миграции получают штампы строго `> P07_HEAD`. Старые миграции и таблицы (`intake_preliminary_requests`, `requests`, `pricing_policy_versions`, `form_throttle_buckets`) не меняются (`0` `ALTER TABLE`).

---

## 1. Аддитивная миграция `p08a_referral_intake` (`D123`, `152-ФЗ`)

Выполняется в одной транзакции (`SET LOCAL search_path = pg_catalog;`) поверх подтверждённых ключей `foundation.*`: `service_cities(id)`, `customers(id)`, `phone_identities(id)`, `requests(id, city_id)`, `intake_preliminary_requests(id)` (только PK `(id)` — `city_id`, `state='CONSUMED'` и `request_id` проверяет триггер), `pricing_policy_versions(id)` (сверка `city_id` и снимка в триггере).

### 1.1. DDL трёх новых таблиц в `foundation`

```sql
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL search_path = pg_catalog;

CREATE TABLE foundation.customer_referral_codes (
  id uuid PRIMARY KEY,
  city_id uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  code varchar(12) NOT NULL,
  referrer_customer_id uuid NOT NULL REFERENCES foundation.customers(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  referrer_phone_identity_id uuid REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  referrer_phone_e164_hmac bytea NOT NULL,
  source_request_id uuid,
  state varchar(16) NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  revoked_at timestamptz(6),
  CONSTRAINT customer_referral_codes_code_key UNIQUE (code),
  CONSTRAINT customer_referral_codes_customer_city_key UNIQUE (referrer_customer_id, city_id),
  CONSTRAINT customer_referral_codes_code_check CHECK (code ~ '^[A-HJ-NP-Z2-9]{6,12}$'),
  CONSTRAINT customer_referral_codes_hmac_len_check CHECK (octet_length(referrer_phone_e164_hmac) = 32),
  CONSTRAINT customer_referral_codes_state_check CHECK (state IN ('ACTIVE', 'REVOKED')),
  CONSTRAINT customer_referral_codes_revoked_pair_check CHECK ((state = 'REVOKED') = (revoked_at IS NOT NULL)),
  CONSTRAINT customer_referral_codes_source_request_fkey FOREIGN KEY (source_request_id, city_id)
    REFERENCES foundation.requests(id, city_id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX customer_referral_codes_hmac_idx
  ON foundation.customer_referral_codes (city_id, referrer_phone_e164_hmac) WHERE state = 'ACTIVE';

CREATE TABLE foundation.preliminary_referral_attributions (
  preliminary_id uuid PRIMARY KEY REFERENCES foundation.intake_preliminary_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  city_id uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  referral_code_id uuid NOT NULL REFERENCES foundation.customer_referral_codes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  entered_code varchar(12) NOT NULL,
  policy_version_id uuid NOT NULL REFERENCES foundation.pricing_policy_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  currency varchar(3) NOT NULL,
  reward_mode varchar(24) NOT NULL,
  friend_discount_minor bigint NOT NULL,
  referrer_reward_minor bigint NOT NULL,
  same_address_policy varchar(32) NOT NULL,
  snapshot_sha256 char(64) NOT NULL,
  recorded_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT preliminary_referral_entered_code_check CHECK (entered_code ~ '^[A-HJ-NP-Z2-9]{6,12}$'),
  CONSTRAINT preliminary_referral_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT preliminary_referral_reward_mode_check CHECK (reward_mode IN ('BONUS_WALLET', 'CASHBACK_PAYOUT')),
  CONSTRAINT preliminary_referral_amounts_check CHECK (friend_discount_minor >= 0 AND referrer_reward_minor >= 0),
  CONSTRAINT preliminary_referral_same_address_check CHECK (same_address_policy IN ('WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH')),
  CONSTRAINT preliminary_referral_sha256_check CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$')
);

CREATE TABLE foundation.request_referral_attributions (
  request_id uuid PRIMARY KEY,
  city_id uuid NOT NULL REFERENCES foundation.service_cities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  referral_code_id uuid NOT NULL REFERENCES foundation.customer_referral_codes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  entered_code varchar(12) NOT NULL,
  policy_version_id uuid NOT NULL REFERENCES foundation.pricing_policy_versions(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  currency varchar(3) NOT NULL,
  reward_mode varchar(24) NOT NULL,
  friend_discount_minor bigint NOT NULL,
  referrer_reward_minor bigint NOT NULL,
  same_address_policy varchar(32) NOT NULL,
  snapshot_sha256 char(64) NOT NULL,
  preliminary_id uuid UNIQUE REFERENCES foundation.intake_preliminary_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  intake_self_check varchar(32) NOT NULL,
  recorded_at timestamptz(6) NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT request_referral_request_fkey FOREIGN KEY (request_id, city_id)
    REFERENCES foundation.requests(id, city_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT request_referral_entered_code_check CHECK (entered_code ~ '^[A-HJ-NP-Z2-9]{6,12}$'),
  CONSTRAINT request_referral_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT request_referral_reward_mode_check CHECK (reward_mode IN ('BONUS_WALLET', 'CASHBACK_PAYOUT')),
  CONSTRAINT request_referral_amounts_check CHECK (friend_discount_minor >= 0 AND referrer_reward_minor >= 0),
  CONSTRAINT request_referral_same_address_check CHECK (same_address_policy IN ('WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH')),
  CONSTRAINT request_referral_sha256_check CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT request_referral_self_check_check CHECK (intake_self_check IN ('PASSED_PHONE_HMAC', 'PASSED_PRELIMINARY_CONVERSION')),
  CONSTRAINT request_referral_preliminary_pair_check CHECK ((preliminary_id IS NOT NULL) = (intake_self_check = 'PASSED_PRELIMINARY_CONVERSION'))
);
```

### 1.2. Guard-триггеры целостности и защита от `TRUNCATE`

Все три функции: **`SECURITY INVOKER SET search_path = pg_catalog`** (`legacy-readiness.ts:671,1105`) + statement-триггеры `BEFORE TRUNCATE`.

```sql
CREATE FUNCTION foundation.customer_referral_codes_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE v_req_cust uuid;
BEGIN
  IF TG_OP IN ('TRUNCATE','DELETE') THEN RAISE EXCEPTION '% forbidden', TG_OP USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'ACTIVE' OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'Must start ACTIVE' USING ERRCODE = '23514'; END IF;
    NEW.created_at := statement_timestamp();
    IF NEW.source_request_id IS NOT NULL THEN
      SELECT r.customer_id INTO v_req_cust FROM foundation.requests r WHERE r.id = NEW.source_request_id AND r.city_id = NEW.city_id;
      IF v_req_cust IS NULL OR v_req_cust <> NEW.referrer_customer_id THEN RAISE EXCEPTION 'source_request mismatch' USING ERRCODE = '23514'; END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.id <> NEW.id OR OLD.city_id <> NEW.city_id OR OLD.code <> NEW.code
     OR OLD.referrer_customer_id <> NEW.referrer_customer_id OR OLD.referrer_phone_identity_id IS DISTINCT FROM NEW.referrer_phone_identity_id
     OR OLD.referrer_phone_e164_hmac <> NEW.referrer_phone_e164_hmac OR OLD.source_request_id IS DISTINCT FROM NEW.source_request_id
     OR OLD.created_at <> NEW.created_at THEN RAISE EXCEPTION 'Immutable columns' USING ERRCODE = '42501'; END IF;
  IF NOT (OLD.state = 'ACTIVE' AND NEW.state = 'REVOKED') THEN RAISE EXCEPTION 'Only ACTIVE->REVOKED' USING ERRCODE = '23514'; END IF;
  NEW.revoked_at := statement_timestamp(); RETURN NEW;
END; $$;
CREATE TRIGGER customer_referral_codes_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON foundation.customer_referral_codes
  FOR EACH ROW EXECUTE FUNCTION foundation.customer_referral_codes_guard();
CREATE TRIGGER customer_referral_codes_no_truncate BEFORE TRUNCATE ON foundation.customer_referral_codes
  FOR EACH STATEMENT EXECUTE FUNCTION foundation.customer_referral_codes_guard();

CREATE FUNCTION foundation.preliminary_referral_attributions_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE v_pc uuid; v_c foundation.customer_referral_codes%ROWTYPE; v_p foundation.pricing_policy_versions%ROWTYPE;
BEGIN
  IF TG_OP IN ('TRUNCATE','UPDATE','DELETE') THEN RAISE EXCEPTION 'append-only' USING ERRCODE = '42501'; END IF;
  SELECT p.city_id INTO v_pc FROM foundation.intake_preliminary_requests p WHERE p.id = NEW.preliminary_id;
  IF v_pc IS NULL OR v_pc <> NEW.city_id THEN RAISE EXCEPTION 'city mismatch' USING ERRCODE = '23514'; END IF;
  SELECT * INTO v_c FROM foundation.customer_referral_codes c WHERE c.id = NEW.referral_code_id;
  IF NOT FOUND OR v_c.city_id <> NEW.city_id OR v_c.state <> 'ACTIVE' OR v_c.code <> NEW.entered_code THEN
    RAISE EXCEPTION 'code invalid' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_p FROM foundation.pricing_policy_versions v WHERE v.id = NEW.policy_version_id;
  IF NOT FOUND OR v_p.city_id <> NEW.city_id OR NOT v_p.referral_enabled OR v_p.currency <> NEW.currency
     OR v_p.referral_reward_mode <> NEW.reward_mode OR v_p.referral_friend_discount_minor <> NEW.friend_discount_minor
     OR v_p.referral_referrer_reward_minor <> NEW.referrer_reward_minor OR v_p.referral_same_address_policy <> NEW.same_address_policy THEN
    RAISE EXCEPTION 'policy mismatch' USING ERRCODE = '23514';
  END IF;
  NEW.recorded_at := statement_timestamp(); RETURN NEW;
END; $$;
CREATE TRIGGER preliminary_referral_attributions_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON foundation.preliminary_referral_attributions
  FOR EACH ROW EXECUTE FUNCTION foundation.preliminary_referral_attributions_guard();
CREATE TRIGGER preliminary_referral_attributions_no_truncate BEFORE TRUNCATE ON foundation.preliminary_referral_attributions
  FOR EACH STATEMENT EXECUTE FUNCTION foundation.preliminary_referral_attributions_guard();

CREATE FUNCTION foundation.request_referral_attributions_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  v_rc uuid; v_ok boolean; v_c foundation.customer_referral_codes%ROWTYPE;
  v_p foundation.pricing_policy_versions%ROWTYPE; v_pa foundation.preliminary_referral_attributions%ROWTYPE;
BEGIN
  IF TG_OP IN ('TRUNCATE','UPDATE','DELETE') THEN RAISE EXCEPTION 'append-only' USING ERRCODE = '42501'; END IF;
  SELECT r.customer_id INTO v_rc FROM foundation.requests r WHERE r.id = NEW.request_id AND r.city_id = NEW.city_id;
  IF v_rc IS NULL THEN RAISE EXCEPTION 'request missing' USING ERRCODE = '23503'; END IF;
  SELECT * INTO v_c FROM foundation.customer_referral_codes c WHERE c.id = NEW.referral_code_id;
  IF NOT FOUND OR v_c.city_id <> NEW.city_id OR v_c.code <> NEW.entered_code THEN
    RAISE EXCEPTION 'code invalid' USING ERRCODE = '23514';
  END IF;
  IF v_rc = v_c.referrer_customer_id THEN RAISE EXCEPTION 'self-referral' USING ERRCODE = '23514'; END IF;
  IF NEW.preliminary_id IS NOT NULL THEN
    -- state = 'ACTIVE' уже проверен триггером preliminary_referral_attributions_guard() при подаче А1.2;
    -- последующий отзыв рефкода до звонка менеджеру не должен ронять redeemPreliminary с SQLSTATE 23514.
    SELECT EXISTS(SELECT 1 FROM foundation.intake_preliminary_requests p
      WHERE p.id = NEW.preliminary_id AND p.city_id = NEW.city_id AND p.state = 'CONSUMED' AND p.request_id = NEW.request_id) INTO v_ok;
    IF NOT v_ok THEN RAISE EXCEPTION 'preliminary state/request mismatch' USING ERRCODE = '23514'; END IF;
    SELECT * INTO v_pa FROM foundation.preliminary_referral_attributions pa WHERE pa.preliminary_id = NEW.preliminary_id AND pa.city_id = NEW.city_id;
    IF NOT FOUND OR v_pa.referral_code_id <> NEW.referral_code_id OR v_pa.entered_code <> NEW.entered_code
       OR v_pa.policy_version_id <> NEW.policy_version_id OR v_pa.currency <> NEW.currency
       OR v_pa.reward_mode <> NEW.reward_mode OR v_pa.friend_discount_minor <> NEW.friend_discount_minor
       OR v_pa.referrer_reward_minor <> NEW.referrer_reward_minor OR v_pa.same_address_policy <> NEW.same_address_policy
       OR v_pa.snapshot_sha256 <> NEW.snapshot_sha256 THEN RAISE EXCEPTION 'preliminary snapshot mismatch' USING ERRCODE = '23514'; END IF;
  ELSE
    IF v_c.state <> 'ACTIVE' THEN
      RAISE EXCEPTION 'code invalid' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO v_p FROM foundation.pricing_policy_versions v WHERE v.id = NEW.policy_version_id;
    IF NOT FOUND OR v_p.city_id <> NEW.city_id OR NOT v_p.referral_enabled OR v_p.currency <> NEW.currency
       OR v_p.referral_reward_mode <> NEW.reward_mode OR v_p.referral_friend_discount_minor <> NEW.friend_discount_minor
       OR v_p.referral_referrer_reward_minor <> NEW.referrer_reward_minor OR v_p.referral_same_address_policy <> NEW.same_address_policy THEN
      RAISE EXCEPTION 'policy mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.recorded_at := statement_timestamp(); RETURN NEW;
END; $$;
CREATE TRIGGER request_referral_attributions_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON foundation.request_referral_attributions
  FOR EACH ROW EXECUTE FUNCTION foundation.request_referral_attributions_guard();
CREATE TRIGGER request_referral_attributions_no_truncate BEFORE TRUNCATE ON foundation.request_referral_attributions
  FOR EACH STATEMENT EXECUTE FUNCTION foundation.request_referral_attributions_guard();
```

### 1.3. Поколоночные ACL для `fixlevelup_runtime` и самопроверка

Серверные штампы `created_at` и `recorded_at` выставляются БД/триггером (`statement_timestamp()`), поэтому исключены из `GRANT INSERT`.

```sql
REVOKE ALL ON TABLE foundation.customer_referral_codes, foundation.preliminary_referral_attributions,
  foundation.request_referral_attributions FROM PUBLIC, fixlevelup_runtime;
REVOKE ALL ON FUNCTION foundation.customer_referral_codes_guard(),
  foundation.preliminary_referral_attributions_guard(),
  foundation.request_referral_attributions_guard() FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT (id, city_id, code, referrer_customer_id, referrer_phone_identity_id,
              referrer_phone_e164_hmac, source_request_id, state, created_at, revoked_at),
      INSERT (id, city_id, code, referrer_customer_id, referrer_phone_identity_id,
              referrer_phone_e164_hmac, source_request_id, state),
      UPDATE (state, revoked_at) ON foundation.customer_referral_codes TO fixlevelup_runtime;

GRANT SELECT (preliminary_id, city_id, referral_code_id, entered_code, policy_version_id, currency,
              reward_mode, friend_discount_minor, referrer_reward_minor, same_address_policy, snapshot_sha256, recorded_at),
      INSERT (preliminary_id, city_id, referral_code_id, entered_code, policy_version_id, currency,
              reward_mode, friend_discount_minor, referrer_reward_minor, same_address_policy, snapshot_sha256)
  ON foundation.preliminary_referral_attributions TO fixlevelup_runtime;

GRANT SELECT (request_id, city_id, referral_code_id, entered_code, policy_version_id, currency,
              reward_mode, friend_discount_minor, referrer_reward_minor, same_address_policy,
              snapshot_sha256, preliminary_id, intake_self_check, recorded_at),
      INSERT (request_id, city_id, referral_code_id, entered_code, policy_version_id, currency,
              reward_mode, friend_discount_minor, referrer_reward_minor, same_address_policy,
              snapshot_sha256, preliminary_id, intake_self_check)
  ON foundation.request_referral_attributions TO fixlevelup_runtime;

DO $$ DECLARE rel text; BEGIN
  FOREACH rel IN ARRAY ARRAY['customer_referral_codes','preliminary_referral_attributions','request_referral_attributions'] LOOP
    IF has_table_privilege('fixlevelup_runtime', 'foundation.' || rel,
       'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') THEN
      RAISE EXCEPTION 'Table-level privilege forbidden on %', rel;
    END IF;
  END LOOP;
END $$;
COMMIT;
```

### 1.4. Пины и тесты цепочки миграций

1. [`p07-profile-catalog.ts`](../apps/api/src/infrastructure/database/p07-profile-catalog.ts): `P07_HEAD`, `P07_POST_04_TABLES`, `P07_POST_04_FUNCTIONS`, `P07_MIGRATIONS`, `P07_HISTORY_MANIFEST_DIGEST`, `P07_PINS`, `P07_PHYSICAL_CONTRACT_DIGEST` (`:776,781`) и `absentArtifactsSql()` в [`legacy-readiness.ts`](../apps/api/src/infrastructure/database/legacy-readiness.ts).
2. [`prisma/schema.prisma`](../prisma/schema.prisma) (3 новые модели: `CustomerReferralCode`, `PreliminaryReferralAttribution`, `RequestReferralAttribution`; в `PreliminaryReferralAttribution` и `RequestReferralAttribution` поле `preliminaryId` объявляется **скалярным (`String @db.Uuid` / `String? @db.Uuid` без `@relation`)**, поскольку таблица `foundation.intake_preliminary_requests` (`035`) намеренно отсутствует в `schema.prisma` по образцу `ChannelBindingConsentChange` в `prisma/schema.prisma:3915`, а физический `FOREIGN KEY` на `foundation.intake_preliminary_requests(id)` обеспечивается SQL-миграцией §1.1), [`launch.mjs`](../infra/p0305-browser-smoke/launch.mjs), [`inventory-check.mjs`](../infra/p0305-browser-smoke/inventory-check.mjs), [`auth-db-fixture.ts`](../apps/api/tests/auth-db-fixture.ts).
3. Тесты: `p04-ext-migrations-db`, `p04-ext-columns-db` (`stopBefore` до `046`, без пина `P07_HEAD`), `staff-pwa-migrations-db`, `p07-044-migrations-db`, `p07-06-migrations-db`, `p07-profile-db`, `p07-upgrade-db`, `p07-store-migrations-db`, `p07-store-upgrade-db`, **`p07-store-t-entry.test.ts`** (`absentArtifactsSql()`).

---

## 2. Модуль публичного чтения сайта `apps/api/src/public-site/*`

### 2.1. Файлы и транспортная политика (`RouteFamilyPolicy`)

`apps/api/src/public-site/`: `public-site.module.ts` (`PublicSiteModule.register` в `T`), `public-site.controller.ts` (`@Controller('api/v1/public')` + собственный фильтр `@UseFilters(PublicSiteProblemFilter)` с закрытым словарём кодов `CONFIGURATION_INCOMPLETE`, `NOT_FOUND`, `INVALID_REQUEST`, `UNAUTHORIZED`, `CSRF_INVALID`, `ORIGIN_REJECTED`, `QUOTA`), `public-site.reads.ts` (`fixlevelup_runtime` SQL), `public-site.contracts.ts` (DTO/валидация).
- **Точные листовые префиксы в [`route-family.ts`](../apps/api/src/runtime/route-family.ts#L67-L71) (запрет широкого `/api/v1/public`):** регистрация широкого `prefix: '/api/v1/public'` в `registerRouteFamilyPolicy` **запрещена**, так как `routeFamilyPolicyFor` ищет первый совпавший префикс через `POLICIES.find(...)` и широкий префикс сломал бы `rawBody: true` у `/api/v1/public/preliminary-intakes` и `bodyLimit: 32_768` у `/api/v1/public/customer-channels` и `/api/v1/public/warranty-cards`. Вместо этого:
  - `PublicSiteModule` регистрирует в `route-family.ts` точные листовые префиксы: для анонимных `P`-маршрутов (`/api/v1/public/site`, `/api/v1/public/appliance-categories`, `/api/v1/public/brands`, `/api/v1/public/faults`, `/api/v1/public/prices`, `/api/v1/public/service-areas`, `/api/v1/public/reviews`, `/api/v1/public/callback-intervals`) с `rawBody: false, bodyLimit: 16_384` и `decorate: Cache-Control: public, max-age=60, stale-while-revalidate=300`; для `F`-маршрутов (`/api/v1/public/price-preview`, `/api/v1/public/referral-codes`, `/api/v1/public/availability`) с `rawBody: false, bodyLimit: 16_384` и `decorate: Cache-Control: no-store`;
  - `PublicFilesHttpModule` регистрирует листовые префиксы `/api/v1/public/upload-policy` (`rawBody: false, bodyLimit: 16_384`, `Cache-Control: public, max-age=60`) и `/api/v1/public/files` (`rawBody: false, bodyLimit: 16_384`, `Cache-Control: no-store`);
  - в `boundedJsonForFormSession` ([`apps/api/src/form-session/body-parser.ts:19-21`](../apps/api/src/form-session/body-parser.ts#L19-L21), по образцу исключения `/warranty-cards`) эти листовые префиксы исключаются из `withinNamespace` и делегируются в `boundedJson` (где применяется их `RouteFamilyPolicy`), а бинарный маршрут `POST /api/v1/public/files/upload-intents/:intentId/upload` пропускается как в `intakeBody`, так и в `boundedJsonForFormSession`/`boundedJson` без чтения тела JSON-парсером.
- Заголовок `Authorization` на маршрутах `public-site` → `401 UNAUTHORIZED` до БД. Все `GET`/`HEAD`-маршруты `public-site` и `files/public-http`, делегированные из `boundedJsonForFormSession` в `boundedJson` (где `family`-ветка в [`settings/management/body-parser.ts:108-117`](../apps/api/src/settings/management/body-parser.ts#L108-L117) не выставляет `forbidBody`), обязаны отвергать непустое тело запроса вызовом `assertNoGetBody(req)` (`400 INVALID_REQUEST` по образцу [`channels/admin/http.ts:48-54`](../apps/api/src/channels/admin/http.ts#L48-L54)).
- `P`-роуты: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: public, max-age=60, stale-while-revalidate=300`.
- `F`-роуты (`price-preview`, `referral-codes/preview`, `availability/search`): `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Origin` (`403 ORIGIN_REJECTED`), `X-Form-Session-Id` + `__Host-fixlevelup_f_<uuid>` (`401 UNAUTHORIZED` при отсутствии/чужой сессии), `X-CSRF-Token` (`403 CSRF_INVALID`).

### 2.2. Резолв `SINGLE_CITY` (`ТЗ §4.3`, `ADR12`, `API.md §3.1`)

Последняя запись `business_settings_versions` (`launch_mode='SINGLE_CITY'`, `primary_city_id IS NOT NULL`) → в `service_cities` строка `id=primary_city_id` имеет `lifecycle='ACTIVE'`, `current_version_id IS NOT NULL` и активный город **ровно один** → чтение `service_city_versions(city_id, id)`. При любом сбое — **`503 CONFIGURATION_INCOMPLETE`** без fallback.

### 2.3. Таблица маршрутов и точные JSON DTO (10 эндпоинтов)

Суммы (`minMinor`, `maxMinor`, `friendDiscountMinor`, `referrerRewardMinor`) сериализуются **десятичными строками `Minor`** (`"150000"`, как в `P04` и `referral.ts`). Поля `sourceRef`, `reviewedBy`, `permissionRef` не отдаются. Для цен (`faults`, `prices`, `price-preview`) обязателен join `foundation.public_price_estimate_series s` (`s.archived_at IS NULL`), `catalog_directory_entries cde` (`cde.archived_at IS NULL AND cde.current_version_id IS NOT NULL`), **`foundation.public_price_estimate_periods p`** (`p.valid_from <= $now AND (COALESCE(p.closed_effective_until, p.scheduled_until) IS NULL OR COALESCE(p.closed_effective_until, p.scheduled_until) > $now)`) и `public_price_estimates e` ([`estimate-preview.ts:538-546`](../apps/api/src/channels/shared/estimate-preview.ts#L538-L546)).

| # | Метод и путь (`P`/`F`) | БД-логика и точный JSON DTO (`200`) / коды ошибок |
|---|---|---|
| 1 | `GET /api/v1/public/site` (`P`) | `business_settings_versions`, `service_cities/versions`, `content_blocks/revisions` (`archived_at IS NULL`, `current_revision_id IS NOT NULL`, `CITY` или `COMPANY` при `allow_company_fallback`), активный период `pricing_policy_periods` → `pricing_policy_versions` (`046`: только публичная сводка гарантийного коридора и реферальной программы, без `maxMasterMarkupBps`/`itemRoundingStepMinor`). `{ company: { operatorName, operatorRegistrationId, operatorAddress }, city: { cityId, code, displayName, addressDisplay, timezone, publicContact, officeHours }, blocks: [{ code, kind, scope, title, body, publishedAt }], policy: { warrantyMinMonths: number \| null, warrantyMaxMonths: number \| null, referralProgram: { enabled: boolean, rewardMode: 'BONUS_WALLET' \| 'CASHBACK_PAYOUT', friendDiscountMinor: string, currency: string } \| null } \| null }`. `401`, `503`. |
| 2 | `GET /api/v1/public/appliance-categories` (`P`) | `catalog_directory_entries/versions` (`CATEGORY`, `archived_at IS NULL`, `current_version_id IS NOT NULL`). `{ items: [{ id, title, description }] }`. `401`, `503`. |
| 3 | `GET /api/v1/public/brands?categoryId=<uuid>` (`P`) | В `019` у `BRAND` `category_id IS NULL`: (1) проверка активной `CATEGORY` (`404`); (2) при наличии опубликованных `MODEL` (`category_id=$categoryId AND archived_at IS NULL`) — связанные активные `BRAND`; (3) иначе — все активные `BRAND`; (4) `ORDER BY title ASC, id ASC`. `{ categoryId, allowFreeModelText: true, items: [{ id, title, description }] }`. `400`, `401`, `404`, `503`. |
| 4 | `GET /api/v1/public/faults?categoryId=<uuid>` (`P`) | Активная `CATEGORY` (`404`); `cde.kind='FAULT' AND cde.category_id=$categoryId AND cde.archived_at IS NULL AND cde.current_version_id IS NOT NULL` + опц. left join оценок (`s`, `p`, `e`). `{ categoryId, items: [{ id, title, description, estimate: { minMinor, maxMinor, currency, disclaimer } \| null }] }`. `400`, `401`, `404`, `503`. |
| 5 | `GET /api/v1/public/prices?categoryId=<uuid>` (`P`) | Активная `CATEGORY` (`404`); join `s`, `cde` (+ опц. `flt`), `p`, `e`. `{ categoryId, items: [{ seriesId, code, faultId, title, currency, minMinor, maxMinor, conditions, disclaimer, validFrom, validUntil }] }`. `400`, `401`, `404`, `503`. |
| 6 | `GET /api/v1/public/service-areas` (`P`) | `service_areas/versions`, `administrative_districts`, `service_area_district_coverage` (`archived_at IS NULL`). `{ cityId, areas: [{ id, code, name, coverageDescription, addressCriteria, districts: [{ districtId, code, name, relation, description }] }] }`. `401`, `503`. |
| 7 | `GET /api/v1/public/reviews` (`P`) | `external_reviews/revisions` (`PROFILE`/`REVIEW`); фильтр `new URL(source_url)`: только `https:` и `hostname` in `['avito.ru','www.avito.ru']` (`ТЗ §4.3`, `ADR12`, `API.md §3.1`). `{ profiles: [{ id, code, title, sourceUrl, publishedAt }], reviews: [{ id, profileId, code, title, sourceUrl, sourceDate, excerpt, rating, publishedAt }] }` (без `permissionRef` и `reviewedBy`). `401`, `503`. |
| 8 | `GET /api/v1/public/callback-intervals` (`P`) | `reference_entries/versions` (`CALLBACK_INTERVAL`, строго `city_id=:resolvedCityId`). `{ cityId, items: [{ id, label, startMinute, endMinute }] }`. `401`, `503`. |
| 9 | `POST /api/v1/public/price-preview` (`F`) | Вход `{ categoryId, faultIds?, urgency?, visitWindows? }` (`faultIds<=32`, `visitWindows?: readonly { from: string; to: string }[]` для расчёта `EVENING`/`NIGHT` в `estimate-preview.ts:360-362`, лишние ключи→`400`, нет категории→`404`); расчёт `estimate-preview.ts` (`s`, `cde`, `p`), закрытый тип `badges: readonly ('EXPRESS' \| 'EVENING' \| 'NIGHT')[]` (`ActiveTariffBadge`, [`estimate-preview.ts:27`](../apps/api/src/channels/shared/estimate-preview.ts#L27)), `policyVersionId` дочитывается из активного периода `foundation.pricing_policy_periods` → `pricing_policy_versions`. При наличии оценок: `{ available: true, minMinor: "150000", maxMinor: "350000", currency: "RUB", badges: ["EXPRESS"], disclaimer, policyVersionId, isFinalQuote: false }`; при отсутствии оценок в городе ([`estimate-preview.ts:393-409`](../apps/api/src/channels/shared/estimate-preview.ts#L393-L409)): `{ available: false, minMinor: null, maxMinor: null, currency: null, badges: [], disclaimer: null, label: ESTIMATE_NEUTRAL_TEXT, policyVersionId: string \| null, isFinalQuote: false }`. `400`, `401`, `403`, `404`, `413`, `503`. |
| 10 | `POST /api/v1/public/referral-codes/preview` (`F`) | Чужая/отсутствующая `F`-сессия → **`401 UNAUTHORIZED`**. Throttling в **`foundation.form_throttle_buckets`** (`023:129`) строго через ключевой **`HMAC-SHA256(throttleSecret, ...)`** (переиспользуется `FormSessionConfig.throttleSecret >= 32` байт по образцу [`FormSessionService.consumeThrottle`](../apps/api/src/form-session/service.ts#L388-L396), так как таблица append-only и хранение бесключевого SHA-256 от IPv4 нарушает `152-ФЗ`): `ANCHOR` `createHmac('sha256', throttleSecret).update('p08a:referral-preview:anchor:' + sessionId).digest('hex')` (`10/60с`) и `SOURCE` `createHmac('sha256', throttleSecret).update('p08a:referral-preview:source:' + sourceKey).digest('hex')` (`30/300с`) → **`429 QUOTA`** (`PublicSiteProblemFilter`). `{ code }` → `INVALID_FORMAT` / `PROGRAM_DISABLED` / `CODE_NOT_FOUND`; успех (0 ПДн): `{ valid: true, normalizedCode, friendDiscountMinor: "50000", currency, rewardMode }`. `400`, `401`, `403`, `429`, `503`. |

---

## 3. Файловый мост `F`-сессии, `channel-links*`, реферальная атрибуция и порт `P09A`

### 3.1. Публичный файловый HTTP-мост (`apps/api/src/files/public-http/*`)

Адаптирует `F`-запросы к `P03-04` без утечки S3-ключей, bucket и pre-signed URL. Допустимы только `image/jpeg`, `image/png`, `image/webp` (`pdf`/SVG/HTML/анимация запрещены); квота **`maxSessionFiles <= 16`** (`MAX_ATTACHMENTS = 16`, [`ready-attachment.ts:86`](../apps/api/src/files/file-access/ready-attachment.ts#L86)). В `P05RepairRequest.attachments` и `preliminary-intakes.publicationIds` передаются **`publicationId` (`foundation.file_publications.id`)**.
- **Транзакции, `RouteFamilyPolicy` и обход JSON-парсера:** `PublicFilesHttpModule` регистрирует листовые префиксы `/api/v1/public/upload-policy` (`public, max-age=60`) и `/api/v1/public/files` (`rawBody: false, bodyLimit: 16_384`, `Cache-Control: no-store`) в `route-family.ts`, с исключением в `boundedJsonForFormSession` (`apps/api/src/form-session/body-parser.ts:19-21`). `reserveFileUpload` / `cancelFileUploadIntent` берут `PoolClient` в короткой `READ COMMITTED` транзакции (`rowVersion` + `ETag: "v<rowVersion>"`); `uploadReservedFile(pool, ...)` и `processQuarantine(ctx, ...)` принимают **`Pool`** без удержания транзакции на I/O. Бинарный маршрут `POST /api/v1/public/files/upload-intents/:intentId/upload` пропускается в [`intake/http.ts:352`](../apps/api/src/requests/intake/http.ts#L352) (`intakeBody`) и [`form-session/body-parser.ts:19-25`](../apps/api/src/form-session/body-parser.ts#L19-L25) (`boundedJsonForFormSession` / `boundedJson`) без чтения тела JSON-парсером — поток `req` читается напрямую в `uploadReservedFile` до `maxFileBytes`.

| Маршрут (`P`/`F`) | Заголовки (`F`: `Origin`, `X-Form-Session-Id`, cookie, `X-CSRF-Token`) и результат |
|---|---|
| `GET /api/v1/public/upload-policy` (`P`) | Без `Authorization` → `200`: `{ allowedMimeTypes: ['image/jpeg','image/png','image/webp'], maxFileBytes, maxSessionFiles, maxTotalBytes }` (`<= 16`) |
| `POST /api/v1/public/files/upload-intents` (`F`) | F-заголовки + `Idempotency-Key`, `{ mimeType, declaredBytes }` → при отсутствии `GIVEN` `REQUEST_PROCESSING` **`409 CONSENT_REQUIRED`**; `reserveFileUpload(client)` → `201`/`200` + `ETag`: `{ intentId, rowVersion, state: 'RESERVED', expiresAt, replayed }` |
| `POST /api/v1/public/files/upload-intents/:intentId/upload` (`F`) | F-заголовки + `Idempotency-Key`, `Content-Type` (`jpeg`/`png`/`webp`/`octet-stream`), `Content-Length <= declaredBytes` → `uploadReservedFile(pool)` (`QUARANTINED`) → `processQuarantine(ctx)` (EXIF strip) → `readReadyMetadata(ctx, fFile)` ([`read.ts:59`](../apps/api/src/files/file-access/read.ts#L59)) → `200`: `{ intentId, publicationId: ready.fileId, mimeType: ready.mime, byteSize: ready.bytes, state: 'READY' }` |
| `DELETE /api/v1/public/files/upload-intents/:intentId` (`F`) | F-заголовки + `If-Match: "v<rowVersion>"` → `cancelFileUploadIntent(client)` → `200` + `ETag`: `{ intentId, state: 'CANCELLED', rowVersion, cancelledAt, replayed }` |
| `GET /api/v1/requests/:id/attachments` (`M`/`A`, CRM) | `StaffRequestAttachmentsController` (в `PublicFilesHttpModule`, декорирован `@UseFilters(PublicFilesProblemFilter)`, 3 и 5 сегментов после `/api/v1` без пересечения с `@All([...])` `RequestIntakeController`, проходят через `intakeBody → boundedJson` без изменения закрытого `P05_OPERATIONS.length === 16` и без поломки unit-фикстур `requests/card/store.ts:25`): проверяет `assertNoGetBody(req)`, `expectExactOrigin(req, staffOrigin)` ([`auth/http.ts:60-63`](../apps/api/src/auth/http.ts#L60-L63)), `sessionToken(req)` ([`auth/http.ts:28`](../apps/api/src/auth/http.ts#L28)) и вызывает **`P05AuthorizationApi.withP05Read({ kind: 'staff-web', token }, ['requests.read'], async (staff) => { ... })`** ([`authorization.service.ts:1121-1172`](../apps/api/src/authz/authorization.service.ts#L1121-L1172), без `StaffWebAuthGuard`, т.к. `'requests.read'` входит в `P05_SCOPE_CONTRACT`). Внутри callback: при невалидном UUID `:id` или отсутствии строки в `SELECT r.city_id, rco.consent_id AS origin_consent_id FROM foundation.requests r LEFT JOIN foundation.request_channel_origins rco ON rco.request_id = r.id WHERE r.id = $1::uuid` ([`authorize.ts:654-658`](../apps/api/src/history/access/authorize.ts#L654-L658)) **немедленно выбрасывает `NotFoundException` (`404`) до выхода из callback** (до проверки `if (!checked.length)` на [`authorization.service.ts:1168`](../apps/api/src/authz/authorization.service.ts#L1168)); иначе вызывает `await staff.authorizeCity(row.city_id)` (чужой город → `404`), затем общий SQL-хелпер двухветочных предикатов [`client-files/access.ts:56-143`](../apps/api/src/files/client-files/access.ts#L56-L143) **без SQL-комментариев `--` / `/* */`** (`:75, :106`) для совместимости с `readOnlyClient` / `lexGuardSql` ([`authorization.service.ts:296,426`](../apps/api/src/authz/authorization.service.ts#L296)) (`LIVE_CONSENT_SQL`, неоткреплённые `request_files` + `request_client_files`, `delete_state = 'OPEN' AND access_epoch = 1`, `restore_unresolved_scopes`); если `row.origin_consent_id !== null` или есть строки `source_kind === 'C'`, выполняет `await gate.assertRuntimeReady(staff.client)` ([`reconciler.ts:38-62`](../apps/api/src/history/revocation/reconciler.ts#L38-L62), при неготовом `gate` → `404`, не блокируя веб-заявки `F`-ветви в `Q24-CALLBACK-ONLY`) → `200` (`Cache-Control: private, no-store`): `{ items: [{ fileId, sourceKind: 'F' \| 'C', mimeType, byteSize }] }` |
| `GET /api/v1/requests/:id/attachments/:fileId/content` (`M`/`A`, CRM) | Те же проверки `assertNoGetBody(req)`, `expectExactOrigin`, `sessionToken(req)` и **`withP05Read(..., ['requests.read'], ...)`**: при невалидном UUID `:id`/`:fileId` или `!row` немедленно выбрасывает `NotFoundException` (`404`) до `:1168`, вызывает `await staff.authorizeCity(row.city_id)` и тот же свободный от `--`/`/* */` SQL-хелпер [`client-files/access.ts:56-143`](../apps/api/src/files/client-files/access.ts#L56-L143) по `(id, fileId)` (нет видимой строки → `404`); для мессенджерной **`C`-ветви** (`source_kind === 'C'` или `row.origin_consent_id !== null`) внутри транзакции проверяется `await gate.assertRuntimeReady(staff.client)` (неготовый `gate` → `404`), тогда как для веб-вложений **`F`-ветви** (`source_kind === 'F'`, `origin_consent_id === null`) `RevocationRuntimeGate` не требуется (гарантируя работу сценария `4` и в `Q24-CALLBACK-ONLY` без `cloud-witness`). **`withP05Read` возвращает авторизованный дескриптор файла и закрывает БД-транзакцию до сетевого чтения S3** (как `admitClientFileRead` в [`client-files/access.ts:686-711`](../apps/api/src/files/client-files/access.ts#L686-L711)): после `COMMIT` для `F`-ветви байты читаются через `fStorageReader(bucket, key)`, а для `C`-ветви — `storage.getObject(bucket, key)` + AEAD-расшифровка `openClientFileBytes` ([`lifecycle.ts:65,77`](../apps/api/src/files/client-files/lifecycle.ts#L65)). Отдаёт очищенные от EXIF байты с `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` (ноль внешних S3 URL; отображается в карточке `/crm/requests/[id]` для сценария `4`) |

**Полный маппинг ошибок в `@UseFilters(PublicFilesProblemFilter)`:** фильтр `@UseFilters(PublicFilesProblemFilter)` монтируется **на оба контроллера** `PublicFilesHttpModule` — `PublicFilesController` и `StaffRequestAttachmentsController` (не раздувая `P05_PROBLEM_STATUS` файловыми кодами и не оставляя `AuthorizationError extends Error` на глобальный `ProblemFilter` → `500`). Детерминированная таблица всех кодов `reservations`, `upload-coordinator`, `file-lifecycle`, `file-access`, `P05AuthorizationApi` и HTTP-валидации:

| Ошибка домена / транспорта `P03-04` и `P05` | HTTP статус и код ответа |
|---|---|
| `SESSION_EXPIRED` / `SESSION_REVOKED` / `AuthorizationError('UNAUTHORIZED')` ([`authorization.service.ts:29`](../apps/api/src/authz/authorization.service.ts#L29); невалидная `F`- или staff-сессия, `Authorization` на `F`-пути) | `401 UNAUTHORIZED` |
| `ORIGIN_REJECTED` / `CSRF_INVALID` (`F`-путь); `AuthorizationError('FORBIDDEN')` / `ForbiddenException` (`expectExactOrigin` на CRM-пути); `AuthorizationError('PASSWORD_CHANGE_REQUIRED')` ([`intake/http.ts:846-856`](../apps/api/src/requests/intake/http.ts#L846-L856)) | `403 ORIGIN_REJECTED` / `403 CSRF_INVALID` / `403 FORBIDDEN` / `403 PASSWORD_CHANGE_REQUIRED` |
| `NOT_FOUND` / `NotFoundException` / `RequestFailure('NOT_FOUND')` (чужая `F`-сессия, чужой город `authorizeCity`, несуществующая заявка/`:fileId`, неготовый `RevocationRuntimeGate`) | `404 NOT_FOUND` |
| `CONSENT_REQUIRED` (`CONSENT_*`) | `409 CONSENT_REQUIRED` |
| `IDEMPOTENCY_CONFLICT` | `409 IDEMPOTENCY_KEY_REUSED` |
| `ABORTED` (`upload-coordinator` / `file-lifecycle` disconnect или таймаут префикса) | `408 REQUEST_TIMEOUT` |
| `INTENT_CANCELLED` / `INTENT_EXPIRED` / `ALREADY_QUARANTINED` / `ATTEMPT_ACTIVE` / `ATTEMPT_FAILED` / `STALE_ATTEMPT` / `PROCESSING_ACTIVE` / `STALE_CLAIM` / `TICKET_CLOSED` / `CONFLICT` / `ALREADY_EXISTS` | `409 CONFLICT` |
| `INVALID_INPUT` / `INVALID_REFERENCE` / `UNSUPPORTED_OWNER` / `SOURCE_FAILED` / `SIGNATURE_MISMATCH` (`415` `Content-Type`, `413` размер / превышение `declaredBytes`, `412` `STALE_VERSION`) | `400 MALFORMED` (`415`, `413`, `412 VERSION_MISMATCH`) |
| `UNSUPPORTED_FORMAT` (`FileLifecycleError`) | `422 UNSUPPORTED_FORMAT` |
| `PROCESSING_DENIED` (`FileLifecycleError`) | `422 FILE_REJECTED` |
| `ACCESS_LIMIT` (а также `QUOTA_*` / `*_BUDGET_EXCEEDED` / `LIVE_OPERATION_LIMIT`) | `429 ACCESS_LIMIT` (`429 QUOTA` для квот резервации) |
| `NOT_CONFIGURED` / `NOT_READY` / `WRITE_OUTCOME_UNKNOWN` / `POLICY_VERSION_CONFLICT` / `AuthorizationError('FAILED')` / `RequestFailure('DEPENDENCY_UNAVAILABLE' \| 'NOT_READY')` (`openClientFileBytes`, сбой чтения S3 `fStorageReader` / `storage.getObject`) | `503 NOT_READY` |

### 3.2. Сохранение контракта `POST /api/v1/public/coverage/check` (`A-03`)

`FormSessionController.checkCoverage` не меняется: принимает строго `{ districtId: uuid }`; любые адресные/контактные поля возвращают **`400 PII_REJECTED`** до согласия. Точное покрытие адреса вычисляется внутри транзакции `CreateRepair`.

### 3.3. Монтирование `channel-links*` в `RequestIntakeController` (без изменения `P05_OPERATIONS`)

Доменные методы `RequestIntake.{issueChannelLink, readChannelLink, confirmChannelLink}` ([`service.ts:792-861`](../apps/api/src/requests/intake/service.ts#L792-L861)) выводятся в HTTP **строго по паттерну `public/preliminary-intakes` в `STAFF-PWA-CORE` (`045`)**:
- **Сохранность `P05_OPERATIONS` и `sendWrite`:**
  - `ETag` в [`sendWrite`](../apps/api/src/requests/intake/http.ts#L387) **НЕ добавляется** ([`p05-verify.mjs:389`](../packages/p03-contracts/p05-verify.mjs#L389) жёстко проверяет `assert.equal(created.etag, null, 'write receipt carries no ETag')`).
  - `channel-links*` **НЕ добавляются** в закрытый список `P05_OPERATIONS` (`16` операций); вместо этого `public/request-session/channel-links`, `public/request-session/channel-links/:linkId` и `public/request-session/channel-links/:linkId/confirm` монтируются напрямую в `RequestIntakeController` (`@All([...])` в [`apps/api/src/requests/intake/http.ts:421`](../apps/api/src/requests/intake/http.ts#L421) + матчер `matchPublicChannelLink(method, target)` в `intakeBody` на `:340-352`), что на 100% сохраняет неизменными и зелёными `P05_OPERATIONS.length === 16`, [`p05-wire.test.ts:65-88`](../apps/api/tests/p05-wire.test.ts#L65-L88), [`p05-release-composition.test.ts:190-197`](../apps/api/tests/p05-release-composition.test.ts#L190-L197) и `:id`-матчер в [`p05-verify.mjs:48`](../packages/p03-contracts/p05-verify.mjs#L48).
- **Точный протокол `ETag` и `deepLinkUrl`:**
  1. После `POST /api/v1/public/repair-requests` (`sendWrite`, без `ETag`) клиент вызывает `GET /api/v1/public/request-session` (`sendRead`), получая актуальный `ETag: "p05-r1-<sha256>"` своей заявки.
  2. Этот `ETag` передаётся в `If-Match` на `POST /api/v1/public/request-session/channel-links` (`issueChannelLink` не меняет `requests.row_version`, поэтому тот же `ETag` остаётся валидным и для `POST .../confirm`, а при необходимости перечитывается через `GET /api/v1/public/request-session`); сам `GET .../channel-links/:linkId` не использует `ETag`/`304` (`Cache-Control: no-store`).
  3. Контроллер резолвит `requestId` по `foundation.request_session_submits.session_id = anchor.id` своей `F`-сессии (`404` при отсутствии, `requestId` никогда не возвращается в `confirmChannelLink`), вызывает `service.issueChannelLink`, и поверх возвращённого `{ linkId, state, issuedAt, expiresAt, token, replayed }` формирует в HTTP-слое `{ linkId, state, issuedAt, expiresAt, deepLinkUrl: result.replayed ? null : buildProviderDeepLink(choice.provider, connectionConfig, result.token), replayed: result.replayed, tokenRedactedOnReplay: result.replayed }` (`MAX` deep-link с `start`/`ref` токеном или `VK` Mini App link после `047`; до `047` `VK` отвергается на [`channel-link.ts:718`](../apps/api/src/requests/intake/channel-link.ts#L718) с `409 CHANNEL_NOT_READY`).

| Операция `matchPublicChannelLink` | Маршрут и заголовки / тело | Ответ (`{ data }`, `Cache-Control: no-store`, без `requestId`) |
|---|---|---|
| `issueChannelLink` | `POST /api/v1/public/request-session/channel-links` (`Origin`, `X-Form-Session-Id`, cookie, `X-CSRF-Token`, `Idempotency-Key`, `If-Match`, `{}`) | `201`/`200`: `{ linkId, state: 'PENDING', issuedAt, expiresAt, deepLinkUrl, tokenRedactedOnReplay, replayed }` (при `replayed: true` `deepLinkUrl: null`, `tokenRedactedOnReplay: true`) |
| `readChannelLink` | `GET /api/v1/public/request-session/channel-links/:linkId` (`Origin` опц., `X-Form-Session-Id`, cookie; без `ETag`/`304`) | `200`: `{ linkId, state, candidateVersion, candidateMask, pairing, issuedAt, expiresAt, nextAction }` |
| `confirmChannelLink` | `POST /api/v1/public/request-session/channel-links/:linkId/confirm` (F-заголовки + `Idempotency-Key`, `If-Match`, `{ candidateVersion, pairing, confirmed: true }`) | `200`: `{ linkId, state: 'CONFIRMED', publicNumber, status, version, replayed }` |

```mermaid
flowchart LR
  F["Браузер F (CreateRepair)"] -->|"GET /request-session"| RS["ETag: p05-r1-sha256"]
  RS -->|"POST /channel-links (If-Match)"| CTL["RequestIntakeController"]
  CTL -->|"session_id -> request_id"| SVC["RequestIntake.issueChannelLink"]
  SVC -->|"VK до 047"| VKB["409 CHANNEL_NOT_READY"]
  SVC -->|"replayed=false"| DL["buildProviderDeepLink (MAX / 047 VK)"]
  SVC -->|"replayed=true"| RED["deepLinkUrl=null, tokenRedactedOnReplay=true"]
  F -->|"CLAIM в мессенджере"| POLL["GET /channel-links/:linkId"]
  POLL -->|"nextAction='CONFIRM'"| CONF["POST /channel-links/:linkId/confirm (If-Match)"]
  CONF -->|"Без requestId"| DONE["CONFIRMED + publicNumber"]
```

### 3.4. Опциональный `referralCode` и `redeemPreliminary` (`D123`)

- **DTO, коды и синхронный цикл `p03-contracts`:** в `CallbackRequest`, `RepairRequest` и корень `POST /api/v1/public/preliminary-intakes` (`{ draft, publicationIds?, referralCode? }`, без попадания в `draft` `D69`) добавляется опциональное `referralCode?: string` (`trim().toUpperCase()`, `^[A-HJ-NP-Z2-9]{6,12}$`). Коды **`REFERRAL_CODE_INACTIVE`** (`409`) и **`REFERRAL_SELF_INVITE_FORBIDDEN`** (`409`) добавляются синхронно через полный цикл обновления контрактов: [`packages/p03-contracts/p05-openapi.mjs`](../packages/p03-contracts/p05-openapi.mjs) + [`packages/p03-contracts/src/p05.ts`](../packages/p03-contracts/src/p05.ts) + [`packages/p03-contracts/p05-verify.mjs`](../packages/p03-contracts/p05-verify.mjs) (`PROBLEM_STATUS`) + [`apps/api/src/common/request-failure.ts`](../apps/api/src/common/request-failure.ts#L15), с обязательным прогоном `node packages/p03-contracts/generate-p05.mjs` и `node packages/p03-contracts/p05-verify.mjs`.
- **Секрет и снимок `046`:** ключ `FIXLEVELUP_REFERRAL_PHONE_HMAC_KEY` (`>= 32` байт, без дефолта в `production`); снимок строится через **`buildReferralPolicySnapshot(activePolicyV2)`** ([`referral.ts:36`](../apps/api/src/pricing/engine/referral.ts#L36)).
- **Пути:** на `CreateCallback`/`CreateRepair` неактивный код/выключенная политика → `409 REFERRAL_CODE_INACTIVE`; `timingSafeEqual(HMAC(e164), referrer_phone_e164_hmac)` или `customerId === referrer_customer_id` → `409 REFERRAL_SELF_INVITE_FORBIDDEN`; иначе пишется `request_referral_attributions` (`PASSED_PHONE_HMAC`). На `А1.2` пишется `preliminary_referral_attributions`. В **`RequestIntake.redeemPreliminary`** ([`service.ts:905-963`](../apps/api/src/requests/intake/service.ts#L905-L963)) от `input.contact.phone` считается `HMAC-SHA256`: вставка в `foundation.request_referral_attributions` (либо фиксация аудита **`REFERRAL_SKIPPED_SELF_INVITE`** при самоприглашении без падения звонка) выполняется внутри транзакции `withP05Command` **строго после** выполнения `UPDATE foundation.intake_preliminary_requests SET state = 'CONSUMED', request_id = ...` ([`preliminary.ts:1280-1282`](../apps/api/src/requests/intake/preliminary.ts#L1280-L1282), сразу после возврата доменного `redeemPreliminary(...)` на [`service.ts:961`](../apps/api/src/requests/intake/service.ts#L961)), чтобы триггер `request_referral_attributions_guard()` видел уже записанные `state = 'CONSUMED'` и `request_id = NEW.request_id`, перенося **исходный снимок из `preliminary_referral_attributions`** (`policy_version_id`, `snapshot_sha256` и суммы 1:1) с `PASSED_PRELIMINARY_CONVERSION`.

### 3.5. Контракт потребления слотов `P09A` (`POST /api/v1/public/availability/search`)

Через DI-токен **`PUBLIC_AVAILABILITY_PORT`** (`J-01`, `D124`, 1:1 с [`P09A-CONTRACT.md §2.3`](P09A-CONTRACT.md#23-реализация-di-порта-public_availability_port-и-occupied_intervals_reader-j-01-сцепка-с-p08a-contractmd-35)) работает `F`-маршрут `POST /api/v1/public/availability/search` (до готовности `P09A` / активной политики города → `503 NOT_READY`): вход `{ categoryId, faultIds, districtId?, dateFrom, days: 1..7 }`; выход (`200`, `Cache-Control: no-store`, как для режима `LIVE_CAPACITY`, так и для `STANDARD_WINDOWS` по `D124`) `{ cityId, timezone, isGuaranteed: false, manualPreferenceAllowed: true, slots: [{ slotId, from, to, availability, badge }] }` (ноль `staffId`, ФИО и телефонов).
