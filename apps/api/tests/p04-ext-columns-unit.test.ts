import { createHash, randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { StaffRequest } from '../src/auth/http.js';
import type { P04AuthorizationApi, P04Context } from '../src/authz/authorization.service.js';
import { p046Columns } from '../src/catalog/columns.js';
import type { CatalogClient, PublishItemInput } from '../src/catalog/contracts.js';
import { publishItem } from '../src/catalog/items.js';
import { readCatalogRevision } from '../src/catalog/reads.js';
import { commandFor } from '../src/catalog-management/commands.js';
import { managementPage, managementPageQuery, pageSQL, SqlValues } from '../src/catalog-management/page.js';
import { readManagement } from '../src/catalog-management/reads.js';
import { CatalogManagementRunner } from '../src/catalog-management/runner.js';
import { publishPolicy, publishRule, replacePolicy, replaceRule } from '../src/pricing/repository/mutations.js';
import type { PolicyBody, PublishRuleInput } from '../src/pricing/repository/mutations.js';
import { readPricingInput, readPricingInputV2 } from '../src/pricing/repository/reads.js';

const ALL_046_COLUMNS = [
  'catalog_item_versions.warranty_mode',
  'price_rule_versions.showcase_button_enabled',
  'pricing_policy_versions.max_master_markup_bps',
];

function probeClient(found: readonly string[], failure?: Error): { client: CatalogClient; calls: string[] } {
  const calls: string[] = [];
  const query = ((sql: string) => {
    calls.push(sql);
    if (failure) { return Promise.reject(failure); }
    return Promise.resolve({ rows: [{ found }], rowCount: 1 });
  }) as unknown as CatalogClient['query'];
  return { client: { query }, calls };
}

function mockCatalogTxClient(options: {
  p044?: readonly string[];
  p046?: readonly string[];
  itemKind?: 'WORK' | 'PART';
  ruleKind?: 'DISCOUNT' | 'EXPRESS';
  cityExists?: boolean;
  onQuery?: (sql: string, params?: unknown[]) => unknown;
}) {
  const queries: { sql: string; params: unknown[] | undefined }[] = [];
  const cityVersionId = randomUUID();
  const seriesId = randomUUID();
  const itemVersionId = randomUUID();
  const query = ((sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (options.onQuery) {
      const override = options.onQuery(sql, params);
      if (override !== undefined) { return Promise.resolve(override); }
    }
    if (sql.startsWith('SAVEPOINT') || sql.startsWith('RELEASE SAVEPOINT') || sql.startsWith('ROLLBACK TO SAVEPOINT')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('pg_advisory_xact_lock_shared')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      return Promise.resolve({ rows: [{ read_committed: true }], rowCount: 1 });
    }
    if (sql.includes('pg_catalog.pg_attribute')) {
      const requested = (params?.[0] as string[] | undefined) ?? [];
      if (requested.some((name) => name.includes('estimate_series'))) {
        return Promise.resolve({ rows: [{ found: options.p044 ?? [] }], rowCount: 1 });
      }
      return Promise.resolve({ rows: [{ found: options.p046 ?? [] }], rowCount: 1 });
    }
    if (sql.includes('FROM foundation.catalog_items AS i')) {
      return Promise.resolve({
        rows: [{
          kind: options.itemKind ?? 'WORK',
          category_id: null,
          row_version: 1,
          current_version_id: null,
          archived: false,
          revision_version: null,
        }],
        rowCount: 1,
      });
    }
    if (sql.includes('FROM foundation.service_cities WHERE id=$1 FOR SHARE')) {
      return Promise.resolve({ rows: [{ current_version_id: cityVersionId }], rowCount: 1 });
    }
    if (sql.includes('FROM foundation.pricing_policy_series')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('FROM foundation.price_rule_series')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('FROM foundation.price_rules WHERE id=$1')) {
      return Promise.resolve({ rows: [{ kind: options.ruleKind ?? 'DISCOUNT', row_version: 1, archived: false }], rowCount: 1 });
    }
    if (sql.includes('AS future')) {
      return Promise.resolve({ rows: [{ future: true }], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO foundation.pricing_policy_series') || sql.includes('INSERT INTO foundation.price_rule_series')) {
      return Promise.resolve({ rows: [{ id: seriesId }], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO foundation.catalog_item_versions')
        || sql.includes('INSERT INTO foundation.price_rule_versions')
        || sql.includes('INSERT INTO foundation.price_rule_periods')
        || sql.includes('INSERT INTO foundation.pricing_policy_versions')
        || sql.includes('INSERT INTO foundation.pricing_policy_periods')
        || sql.includes('UPDATE foundation.price_rule_periods')
        || sql.includes('UPDATE foundation.pricing_policy_periods')
        || sql.includes('INSERT INTO foundation.audit_logs')
        || sql.includes('INSERT INTO foundation.outbox_events')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.includes('UPDATE foundation.catalog_items')) {
      return Promise.resolve({ rows: [{ row_version: 2 }], rowCount: 1 });
    }
    if (sql.includes('SELECT EXISTS')) {
      return Promise.resolve({ rows: [{ found: options.cityExists ?? true }], rowCount: 1 });
    }
    if (sql.includes('FROM foundation.catalog_directory_entries')) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (sql.includes('FROM foundation.price_rules')) {
      return Promise.resolve({
        rows: [{
          sort_id: randomUUID(),
          sort_key: 1,
          dto: {
            id: randomUUID(),
            code: 'senior-discount',
            kind: 'DISCOUNT',
            activeShowcase: {
              versionId: itemVersionId,
              title: 'Скидка пенсионерам',
              method: 'RATE',
              base: 'ORDER_BASE',
              currency: 'RUB',
              fixedMinor: null,
              rateBps: 1000,
              showcaseButtonOrder: 1,
            },
          },
        }],
        rowCount: 1,
      });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  }) as unknown as CatalogClient['query'];
  return { client: { query }, queries };
}

describe('P04-EXT slice P04E-3 unit verification', () => {
  it('p046Columns probes pg_attribute, caches only full 046 availability, and retries failures', async () => {
    const full = probeClient(ALL_046_COLUMNS);
    const [a, b] = await Promise.all([p046Columns(full.client), p046Columns(full.client)]);
    expect(a).toEqual({ itemWarranty: true, ruleShowcase: true, policyP04Ext: true });
    expect(b).toBe(a);
    expect(full.calls).toHaveLength(1);
    expect(full.calls[0]).toContain('pg_catalog.pg_attribute');
    expect(full.calls[0]).not.toContain('information_schema');

    const partial = ['catalog_item_versions.warranty_mode'];
    const upgrading = probeClient(partial);
    expect(await p046Columns(upgrading.client)).toEqual({ itemWarranty: true, ruleShowcase: false, policyP04Ext: false });
    partial.push('price_rule_versions.showcase_button_enabled', 'pricing_policy_versions.max_master_markup_bps');
    expect(await p046Columns(upgrading.client)).toEqual({ itemWarranty: true, ruleShowcase: true, policyP04Ext: true });
    expect(upgrading.calls).toHaveLength(2);

    let failOnce = true;
    const retrying: CatalogClient = {
      query: (() => {
        if (failOnce) { failOnce = false; return Promise.reject(new Error('probe-boom')); }
        return Promise.resolve({ rows: [{ found: [] }], rowCount: 1 });
      }) as unknown as CatalogClient['query'],
    };
    await expect(p046Columns(retrying)).rejects.toThrow('probe-boom');
    expect(await p046Columns(retrying)).toEqual({ itemWarranty: false, ruleShowcase: false, policyP04Ext: false });
  });

  it('publishItem validates WORK-only warranty/complexity and gates pre-046 vs 046 inserts', async () => {
    const actor = randomUUID();
    const id = randomUUID();
    const neverQuery: CatalogClient = { query: () => { throw new Error('must not query'); } };

    await expect(publishItem(neverQuery, actor, {
      id, expectedVersion: 1, kind: 'PART', title: 'Part', technicianVisible: true, publicVisible: true,
      warrantyMode: 'NONE',
    } as unknown as PublishItemInput)).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'warrantyMode' });

    await expect(publishItem(neverQuery, actor, {
      id, expectedVersion: 1, kind: 'WORK', durationMinutes: 30, title: 'Work', technicianVisible: true, publicVisible: true,
      warrantyMode: 'MONTHS', warrantyMonths: null,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'warrantyMonths' });

    await expect(publishItem(neverQuery, actor, {
      id, expectedVersion: 1, kind: 'WORK', durationMinutes: 30, title: 'Work', technicianVisible: true, publicVisible: true,
      warrantyMode: 'NONE', warrantyMonths: 12,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'warrantyMonths' });

    const pre046 = mockCatalogTxClient({ p046: [] });
    await expect(publishItem(pre046.client, actor, {
      id, expectedVersion: 1, kind: 'WORK', durationMinutes: 30, title: 'Work', technicianVisible: true, publicVisible: true,
      complexityTier: 'COMPLEX', warrantyMode: 'MONTHS', warrantyMonths: 12,
    })).rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

    const pre046Default = mockCatalogTxClient({ p046: [] });
    await publishItem(pre046Default.client, actor, {
      id, expectedVersion: 1, kind: 'WORK', durationMinutes: 30, title: 'Work', technicianVisible: true, publicVisible: true,
    });
    const legacyInsert = pre046Default.queries.find((q) => q.sql.includes('INSERT INTO foundation.catalog_item_versions'));
    expect(legacyInsert?.sql).not.toContain('warranty_mode');

    const post046 = mockCatalogTxClient({ p046: ALL_046_COLUMNS });
    await publishItem(post046.client, actor, {
      id, expectedVersion: 1, kind: 'WORK', durationMinutes: 30, title: 'Work', technicianVisible: true, publicVisible: true,
      complexityTier: 'MAJOR', warrantyMode: 'MONTHS', warrantyMonths: 24,
    });
    const extInsert = post046.queries.find((q) => q.sql.includes('INSERT INTO foundation.catalog_item_versions'));
    expect(extInsert?.sql).toContain('complexity_tier, warranty_mode, warranty_months');
    expect(extInsert?.params?.slice(-3)).toEqual(['MAJOR', 'MONTHS', 24]);
  });

  it('readCatalogRevision reads 046 warranty columns or returns pre-046 defaults', async () => {
    const id = randomUUID();
    const revisionId = randomUUID();
    const pre = mockCatalogTxClient({
      p046: [],
      onQuery: (sql) => {
        if (sql.includes('FROM foundation.catalog_item_versions AS v')) {
          expect(sql).toContain(`'NONE'::text`);
          return {
            rows: [{
              result: {
                revisionId, version: 1, title: 'Work', description: null, reviewedBy: randomUUID(),
                publishedAt: '2026-12-06T00:00:00.000Z', type: 'item', id, kind: 'WORK', code: 'work',
                categoryId: randomUUID(), unit: 'piece', durationMinutes: 30, technicianVisible: true, publicVisible: true,
                complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
              },
            }],
            rowCount: 1,
          };
        }
        return undefined;
      },
    });
    const rev = await readCatalogRevision(pre.client, { type: 'item', id, revisionId });
    expect(rev).toMatchObject({ complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null });

    const post = mockCatalogTxClient({
      p046: ALL_046_COLUMNS,
      onQuery: (sql) => {
        if (sql.includes('FROM foundation.catalog_item_versions AS v')) {
          expect(sql).toContain('v.complexity_tier');
          expect(sql).toContain('v.warranty_mode');
          expect(sql).toContain('v.warranty_months');
          return { rows: [{ result: { complexityTier: 'STANDARD', warrantyMode: 'MONTHS', warrantyMonths: 6 } }], rowCount: 1 };
        }
        return undefined;
      },
    });
    expect(await readCatalogRevision(post.client, { type: 'item', id, revisionId }))
      .toMatchObject({ complexityTier: 'STANDARD', warrantyMode: 'MONTHS', warrantyMonths: 6 });
  });

  it('publishRule/replaceRule validate showcase fields and gate pre-046 vs 046', async () => {
    const actor = randomUUID();
    const cityId = randomUUID();
    const ruleId = randomUUID();
    const versionId = randomUUID();
    const neverQuery: CatalogClient = { query: () => { throw new Error('must not query'); } };
    const baseRule = {
      cityId, ruleId, expectedVersion: 0, validFrom: '2027-01-01T00:00:00.000Z', sourceRef: 'review://rule',
      title: 'Discount', base: 'ORDER_BASE' as const, currency: 'RUB', method: 'RATE' as const, rateBps: 500, categoryIds: [],
    };

    await expect(publishRule(neverQuery, actor, {
      ...baseRule, kind: 'EXPRESS', showcaseButtonEnabled: true, showcaseButtonOrder: 1,
    } as unknown as PublishRuleInput)).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'showcaseButtonEnabled' });

    await expect(publishRule(neverQuery, actor, {
      ...baseRule, kind: 'DISCOUNT', showcaseButtonEnabled: true, showcaseButtonOrder: null,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'showcaseButtonOrder' });

    await expect(publishRule(neverQuery, actor, {
      ...baseRule, kind: 'DISCOUNT', showcaseButtonEnabled: false, showcaseButtonOrder: 0,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'showcaseButtonOrder' });

    const pre046 = mockCatalogTxClient({ p046: [] });
    await expect(publishRule(pre046.client, actor, {
      ...baseRule, kind: 'DISCOUNT', showcaseButtonEnabled: true, showcaseButtonOrder: 2,
    })).rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

    const pre046Default = mockCatalogTxClient({ p046: [] });
    await publishRule(pre046Default.client, actor, { ...baseRule, kind: 'DISCOUNT' });
    expect(pre046Default.queries.find((q) => q.sql.includes('INSERT INTO foundation.price_rule_versions'))?.sql)
      .not.toContain('showcase_button_enabled');

    const post046 = mockCatalogTxClient({
      p046: ALL_046_COLUMNS,
      onQuery: (sql) => {
        if (sql.includes('FROM foundation.price_rule_periods')) { return { rows: [{ ok: 1 }], rowCount: 1 }; }
        if (sql.includes('FROM foundation.price_rule_series')) { return { rows: [{ id: randomUUID(), row_version: 1, archived: false }], rowCount: 1 }; }
        if (sql.includes('UPDATE foundation.price_rule_series')) { return { rows: [{ row_version: 2 }], rowCount: 1 }; }
        return undefined;
      },
    });
    await replaceRule(post046.client, actor, {
      cityId, ruleId, versionId, expectedVersion: 1, at: '2027-01-01T00:00:00.000Z', sourceRef: 'review://rule',
      kind: 'DISCOUNT', title: 'Discount', base: 'ORDER_BASE', currency: 'RUB', method: 'FIXED', fixedMinor: '50000', categoryIds: [],
      showcaseButtonEnabled: true, showcaseButtonOrder: 0,
    });
    const ruleInsert = post046.queries.find((q) => q.sql.includes('INSERT INTO foundation.price_rule_versions'));
    expect(ruleInsert?.sql).toContain('showcase_button_enabled,showcase_button_order');
    expect(ruleInsert?.params?.slice(-2)).toEqual([true, 0]);
  });

  it('publishPolicy/replacePolicy validate all 9 P04-EXT fields and gate pre-046 vs 046', async () => {
    const actor = randomUUID();
    const cityId = randomUUID();
    const versionId = randomUUID();
    const neverQuery: CatalogClient = { query: () => { throw new Error('must not query'); } };
    const basePolicy: PolicyBody = {
      currency: 'RUB', taxDisplay: 'Без НДС', roundingMode: 'HALF_UP', units: { piece: 0 },
      maxManualDeltaMinor: '0', priorities: [], compatibilities: [],
    };
    const schedule = { cityId, expectedVersion: 0, validFrom: '2027-01-01T00:00:00.000Z', sourceRef: 'review://policy' };

    await expect(publishPolicy(neverQuery, actor, { ...schedule, ...basePolicy, warrantyMinMonths: 6 }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'warrantyCorridor' });
    await expect(publishPolicy(neverQuery, actor, { ...schedule, ...basePolicy, warrantyMinMonths: 12, warrantyMaxMonths: 6 }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'warrantyCorridor' });
    await expect(publishPolicy(neverQuery, actor, { ...schedule, ...basePolicy, maxMasterMarkupBps: 10_001 }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'maxMasterMarkupBps' });
    await expect(publishPolicy(neverQuery, actor, {
      ...schedule, ...basePolicy, itemRoundingStepMinor: '250' as NonNullable<PolicyBody['itemRoundingStepMinor']>,
    })).rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'itemRoundingStepMinor' });
    await expect(publishPolicy(neverQuery, actor, { ...schedule, ...basePolicy, referralEnabled: true }))
      .rejects.toMatchObject({ code: 'INVALID_INPUT', field: 'referralEnabled' });

    const pre046 = mockCatalogTxClient({ p044: ['pricing_policy_versions.express_threshold_minutes'], p046: [] });
    await expect(publishPolicy(pre046.client, actor, { ...schedule, ...basePolicy, maxMasterMarkupBps: 1500 }))
      .rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

    const pre046Default = mockCatalogTxClient({ p044: ['pricing_policy_versions.express_threshold_minutes'], p046: [] });
    await publishPolicy(pre046Default.client, actor, { ...schedule, ...basePolicy });
    const legacyPolicyInsert = pre046Default.queries.find((q) => q.sql.includes('INSERT INTO foundation.pricing_policy_versions'));
    expect(legacyPolicyInsert?.sql).toContain('express_threshold_minutes');
    expect(legacyPolicyInsert?.sql).not.toContain('max_master_markup_bps');

    const post046 = mockCatalogTxClient({
      p044: ['pricing_policy_versions.express_threshold_minutes'],
      p046: ALL_046_COLUMNS,
      onQuery: (sql) => {
        if (sql.includes('FROM foundation.pricing_policy_periods')) { return { rows: [{ ok: 1 }], rowCount: 1 }; }
        if (sql.includes('FROM foundation.pricing_policy_series')) { return { rows: [{ id: randomUUID(), row_version: 1, archived: false }], rowCount: 1 }; }
        if (sql.includes('UPDATE foundation.pricing_policy_series')) { return { rows: [{ row_version: 2 }], rowCount: 1 }; }
        return undefined;
      },
    });
    await replacePolicy(post046.client, actor, {
      cityId, versionId, expectedVersion: 1, at: '2027-01-01T00:00:00.000Z', sourceRef: 'review://policy',
      ...basePolicy, warrantyMinMonths: 6, warrantyMaxMonths: 12, maxMasterMarkupBps: 3000,
      itemRoundingStepMinor: '5000', referralEnabled: true, referralRewardMode: 'CASHBACK_PAYOUT',
      referralFriendDiscountMinor: '30000', referralReferrerRewardMinor: '50000',
      referralSameAddressPolicy: 'FORCE_WALLET_ON_MATCH',
    });
    const extPolicyInsert = post046.queries.find((q) => q.sql.includes('INSERT INTO foundation.pricing_policy_versions'));
    expect(extPolicyInsert?.sql).toContain('warranty_min_months');
    expect(extPolicyInsert?.sql).toContain('referral_same_address_policy');
    expect(extPolicyInsert?.params?.slice(-9)).toEqual([
      6, 12, 3000, '5000', true, 'CASHBACK_PAYOUT', '30000', '50000', 'FORCE_WALLET_ON_MATCH',
    ]);
  });

  it('readPricingInput stays strict v1 while readPricingInputV2 supports pre-046 defaults and 046 columns', async () => {
    const calculationId = randomUUID();
    const cityId = randomUUID();
    const cityVersionId = randomUUID();
    const policyId = randomUUID();
    const ruleId = randomUUID();
    const ruleVersionId = randomUUID();
    const itemId = randomUUID();
    const itemVersionId = randomUUID();
    const priceId = randomUUID();
    const lineId = randomUUID();
    const req = {
      calculationId, cityId, cityVersionId, tariffAt: '2026-12-06T12:00:00.000Z', express: false,
      selections: [{ lineId, itemId, unit: 'piece', quantity: '1' }],
      adjustments: [], evidence: [], visibility: 'TECHNICIAN' as const,
    };
    const baseContext = {
      calculationId, cityId, cityVersionId, timezone: 'UTC',
      pricingAt: '2026-12-06T12:00:00.000Z', tariffAt: '2026-12-06T12:00:00.000Z',
      localAt: '2026-12-06T12:00:00.000', utcOffsetSeconds: 0, express: false,
    };
    const basePolicy = {
      id: policyId, cityId, cityVersionId, currency: 'RUB', taxDisplay: 'Без НДС',
      roundingMode: 'HALF_UP', units: { piece: 0 }, maxManualDeltaMinor: '0',
      priorities: [], compatibilities: [],
      validFrom: '2026-12-01T00:00:00.000Z', effectiveUntil: null,
    };
    const baseRule = {
      id: ruleVersionId, cityId, cityVersionId, ruleId, kind: 'DISCOUNT', title: 'Скидка',
      method: 'FIXED', base: 'ORDER_BASE', currency: 'RUB', fixedMinor: '10000', rateBps: null,
      minBase: null, maxBase: null, minDelta: null, maxDelta: null,
      startMinute: null, endMinute: null, wrapsMidnight: null, categoryIds: [],
      validFrom: '2026-12-01T00:00:00.000Z', effectiveUntil: null,
    };
    const baseItem = {
      lineId, itemId, itemVersionId, kind: 'WORK', categoryId: randomUUID(), unit: 'piece', title: 'Work', quantity: '1',
      price: {
        id: priceId, cityId, cityVersionId, itemId, itemVersionId, amountMinor: '100000', currency: 'RUB', zeroBasis: null,
        validFrom: '2026-12-01T00:00:00.000Z', effectiveUntil: null,
      },
    };

    const v1Client = mockCatalogTxClient({
      p046: ALL_046_COLUMNS,
      onQuery: (sql) => {
        if (sql.includes('FROM tx LEFT JOIN city ON true')) {
          expect(sql).not.toContain('max_master_markup_bps');
          return {
            rows: [{
              status: 'OK',
              context: baseContext,
              policies: [{ childrenOk: true, source: basePolicy }],
              rules: [{ childrenOk: true, source: baseRule }],
              items: [{ invalidField: null, priceCount: 1, source: baseItem }],
            }],
            rowCount: 1,
          };
        }
        return undefined;
      },
    });
    const v1Result = await readPricingInput(v1Client.client, req);
    expect(Object.keys(v1Result.policy)).not.toContain('maxMasterMarkupBps');

    const v2PreClient = mockCatalogTxClient({
      p046: [],
      onQuery: (sql) => {
        if (sql.includes('FROM tx LEFT JOIN city ON true')) {
          expect(sql).toContain(`'WALLET_FREE_CASHBACK_REVIEW'::text`);
          return {
            rows: [{
              status: 'OK',
              context: baseContext,
              policies: [{
                childrenOk: true,
                source: {
                  ...basePolicy,
                  warrantyMinMonths: null, warrantyMaxMonths: null, maxMasterMarkupBps: 0,
                  itemRoundingStepMinor: '1', referralEnabled: false, referralRewardMode: 'BONUS_WALLET',
                  referralFriendDiscountMinor: '0', referralReferrerRewardMinor: '0',
                  referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
                },
              }],
              rules: [{ childrenOk: true, source: { ...baseRule, showcaseButtonEnabled: false, showcaseButtonOrder: null } }],
              items: [{ invalidField: null, priceCount: 1, source: baseItem }],
            }],
            rowCount: 1,
          };
        }
        return undefined;
      },
    });
    const v2Pre = await readPricingInputV2(v2PreClient.client, req);
    expect(v2Pre.policy.maxMasterMarkupBps).toBe(0);
    expect(v2Pre.policy.itemRoundingStepMinor).toBe('1');
    expect(v2Pre.rules[0]?.showcaseButtonEnabled).toBe(false);
    expect(v2Pre.masterMarkupBps).toBe(0);

    const v2PostClient = mockCatalogTxClient({
      p046: ALL_046_COLUMNS,
      onQuery: (sql) => {
        if (sql.includes('FROM tx LEFT JOIN city ON true')) {
          expect(sql).toContain('v.max_master_markup_bps');
          expect(sql).toContain('v.showcase_button_enabled');
          return {
            rows: [{
              status: 'OK',
              context: baseContext,
              policies: [{
                childrenOk: true,
                source: {
                  ...basePolicy,
                  warrantyMinMonths: 6, warrantyMaxMonths: 12, maxMasterMarkupBps: 2500,
                  itemRoundingStepMinor: '5000', referralEnabled: true, referralRewardMode: 'CASHBACK_PAYOUT',
                  referralFriendDiscountMinor: '30000', referralReferrerRewardMinor: '50000',
                  referralSameAddressPolicy: 'ALLOW_BOTH',
                },
              }],
              rules: [{ childrenOk: true, source: { ...baseRule, showcaseButtonEnabled: true, showcaseButtonOrder: 1 } }],
              items: [{ invalidField: null, priceCount: 1, source: baseItem }],
            }],
            rowCount: 1,
          };
        }
        return undefined;
      },
    });
    const v2Post = await readPricingInputV2(v2PostClient.client, {
      ...req, masterMarkupBps: 1500, showcaseDiscountRuleIds: [ruleId],
      referralDiscountMinor: '30000', bonusWalletRedeemMinor: '10000',
    });
    expect(v2Post.policy.maxMasterMarkupBps).toBe(2500);
    expect(v2Post.rules[0]?.showcaseButtonOrder).toBe(1);
    expect(v2Post.masterMarkupBps).toBe(1500);
    expect(v2Post.showcaseDiscountRuleIds).toEqual([ruleId]);
  });

  it('commands.ts copyBody keeps non-WORK and non-DISCOUNT clean and normalizes defaults', () => {
    const cityId = randomUUID();
    const idem = randomUUID();
    const req = (body: unknown, version = 0) => ({
      rawHeaders: ['idempotency-key', idem, 'if-match', `"p04-v${String(version)}"`],
      body,
    }) as unknown as StaffRequest;

    const workOmitted = commandFor(req({
      kind: 'WORK', title: '  Repair  ', durationMinutes: 30, technicianVisible: true, publicVisible: false,
    }, 1), 'itemPublish', { id: randomUUID() });
    const workExplicit = commandFor(req({
      kind: 'WORK', title: 'Repair', durationMinutes: 30, technicianVisible: true, publicVisible: false,
      complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
    }, 1), 'itemPublish', { id: randomUUID() });
    expect(workOmitted.body).toEqual(workExplicit.body);
    expect(workOmitted.body).toEqual({
      kind: 'WORK', title: 'Repair', description: null, durationMinutes: 30,
      technicianVisible: true, publicVisible: false,
    });

    const part = commandFor(req({
      kind: 'PART', title: 'Seal', technicianVisible: true, publicVisible: true,
    }, 1), 'itemPublish', { id: randomUUID() });
    expect(Object.keys(part.body)).not.toContain('warrantyMode');
    expect(Object.keys(part.body)).not.toContain('complexityTier');

    const discountOmitted = commandFor(req({
      kind: 'DISCOUNT', title: 'Senior', method: 'RATE', base: 'ORDER_BASE', currency: 'RUB',
      rateBps: 500, categoryIds: [], validFrom: '2027-01-01T00:00:00.000Z', sourceRef: 'review://rule',
    }), 'ruleVersionPublish', { cityId, ruleId: randomUUID() });
    expect(discountOmitted.body).not.toHaveProperty('showcaseButtonEnabled');
    expect(discountOmitted.body).not.toHaveProperty('showcaseButtonOrder');

    const express = commandFor(req({
      kind: 'EXPRESS', title: 'Fast', method: 'FIXED', base: 'ORDER_BASE', currency: 'RUB',
      fixedMinor: '50000', categoryIds: [], validFrom: '2027-01-01T00:00:00.000Z', sourceRef: 'review://rule',
    }), 'ruleVersionPublish', { cityId, ruleId: randomUUID() });
    expect(Object.keys(express.body)).not.toContain('showcaseButtonEnabled');
    expect(Object.keys(express.body)).not.toContain('showcaseButtonOrder');

    const basePolicy = {
      sourceRef: 'review://policy', validFrom: '2027-01-01T00:00:00.000Z', currency: 'RUB',
      taxDisplay: 'Без НДС', roundingMode: 'HALF_UP', units: { piece: 0 },
      maxManualDeltaMinor: '0', priorities: [], compatibilities: [],
    };
    const polOmitted = commandFor(req(basePolicy), 'policyPublish', { cityId });
    const polDefaults = commandFor(req({
      ...basePolicy,
      expressThresholdMinutes: 120,
      warrantyMinMonths: null,
      warrantyMaxMonths: null,
      maxMasterMarkupBps: 0,
      itemRoundingStepMinor: '1',
      referralEnabled: false,
      referralRewardMode: 'BONUS_WALLET',
      referralFriendDiscountMinor: '0',
      referralReferrerRewardMinor: '0',
      referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
    }), 'policyPublish', { cityId });
    expect(polOmitted.body).toEqual(polDefaults.body);
    expect(polOmitted.body).toEqual({ ...basePolicy, validUntil: null, expressThresholdMinutes: 120 });
  });

  it('accepts a legacy city rules cursor for both default and explicit non-showcase requests', () => {
    const cityId = randomUUID();
    const scope = ['cityRules', [['cityId', cityId]], [cityId]];
    const binding = createHash('sha256').update(JSON.stringify([scope, 1, false, null])).digest('base64url');
    const position = ['discount-code', randomUUID()];
    const cursor = Buffer.from(JSON.stringify([1, binding, position]), 'utf8').toString('base64url');
    const options = { order: 'code', showcaseOnly: true } as const;
    expect(managementPageQuery(`?limit=1&cursor=${cursor}`, options, scope).position).toEqual(position);
    expect(managementPageQuery(`?limit=1&cursor=${cursor}&showcaseOnly=false`, options, scope).position).toEqual(position);
  });

  it('page.ts and reads.ts handle showcaseOnly=true pagination, effectiveOrder, pre-046 empty, and runner 409', async () => {
    const cityId = randomUUID();
    const scope = ['cityRules', [['cityId', cityId]], [cityId]];
    const page1 = managementPageQuery('?limit=1&showcaseOnly=true', { order: 'code', showcaseOnly: true }, scope);
    expect(page1.showcaseOnly).toBe(true);

    const rowId = randomUUID();
    const paged = managementPage([
      { sort_id: rowId, sort_key: 0, dto: { id: rowId } },
      { sort_id: randomUUID(), sort_key: 1, dto: { id: randomUUID() } },
    ], page1);
    const nextCursor = paged.pageInfo.nextCursor;
    expect(nextCursor).toBeTypeOf('string');

    const page2 = managementPageQuery(`?limit=1&showcaseOnly=true&cursor=${encodeURIComponent(nextCursor ?? '')}`,
      { order: 'code', showcaseOnly: true }, scope);
    expect(page2.position).toEqual([0, rowId]);

    expect(() => managementPageQuery(`?limit=1&cursor=${encodeURIComponent(nextCursor ?? '')}`,
      { order: 'code', showcaseOnly: true }, scope)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT', field: 'cursor' }));

    const sqlVals = new SqlValues();
    const cut = pageSQL(sqlVals, page2, 'showcase', 'e.id', 'v.showcase_button_order');
    expect(cut.where).toBe('(v.showcase_button_order,e.id) > ($1::integer,$2::uuid)');
    expect(cut.tail).toContain('ORDER BY v.showcase_button_order ASC, e.id ASC');

    const preCityMissing = mockCatalogTxClient({ p046: [], cityExists: false });
    await expect(readManagement(preCityMissing.client, 'cityRules', { cityId }, '?showcaseOnly=true', null))
      .rejects.toMatchObject({ code: 'NOT_FOUND', field: 'cityId' });

    const preEmpty = mockCatalogTxClient({ p046: [], cityExists: true });
    expect(await readManagement(preEmpty.client, 'cityRules', { cityId }, '?showcaseOnly=true', null))
      .toEqual({ items: [], pageInfo: { nextCursor: null } });

    const postRules = mockCatalogTxClient({ p046: ALL_046_COLUMNS, cityExists: true });
    const res = await readManagement(postRules.client, 'cityRules', { cityId }, '?showcaseOnly=true', null) as { items: unknown[] };
    expect(res.items).toHaveLength(1);
    const selectSql = postRules.queries.find((q) => q.sql.includes('v.showcase_button_enabled=true'))?.sql ?? '';
    expect(selectSql).toContain('foundation.price_rule_periods p');
    expect(selectSql).toContain('ORDER BY v.showcase_button_order ASC, e.id ASC');

    const auth: P04AuthorizationApi = {
      withP04: (_proof, _mode, _caps, _target, run) => {
        const txClient = mockCatalogTxClient({ p046: [] }).client;
        const pgClient = new pg.Client();
        pgClient.query = txClient.query;
        const ctx: P04Context = {
          staffId: randomUUID(),
          client: pgClient as P04Context['client'],
          target: { scope: 'COMPANY' },
          cityIds: null,
          recheck: () => Promise.resolve(),
        };
        return run(ctx);
      },
    };
    const runner = new CatalogManagementRunner(auth);
    const cmd = commandFor({
      rawHeaders: ['idempotency-key', randomUUID(), 'if-match', '"p04-v1"'],
      body: {
        kind: 'WORK', title: 'Work', durationMinutes: 30, technicianVisible: true, publicVisible: false,
        warrantyMode: 'MONTHS', warrantyMonths: 12,
      },
    } as unknown as StaffRequest, 'itemPublish', { id: randomUUID() });
    await expect(runner.execute({ kind: 'staff-web', token: 't' }, cmd)).rejects.toBeInstanceOf(ConflictException);
  });
});
