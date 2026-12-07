/**
 * P04-EXT · `p046Columns` pre-`046` compatibility & `046` caching on isolated PostgreSQL
 * (docs/P04-EXT-CONTRACT.md §2, §6).
 *
 * Proves on real `S0` (`001..021`), `S3` (`001..024`), `044` (`stopBefore: 045`), and
 * `045` (`stopBefore: 046`) databases that:
 *  - `p046Columns(client)` returns `{ itemWarranty: false, ruleShowcase: false, policyP04Ext: false }`
 *  - reads return documented compatibility defaults (and `readPricingInput` stays strict v1)
 *  - default writes succeed cleanly; non-default P04-EXT writes throw
 *    `CatalogError('SCHEMA_UPGRADE_REQUIRED')` and `CatalogManagementRunner` maps to `409`
 *  - `GET /pricing/cities/{cityId}/rules?showcaseOnly=true` returns empty page for an
 *    existing city and `404` (`NotFoundException`) for an unknown city
 *  - `p046Columns` does not cache `false` across a `045 -> 046` upgrade and caches once `true`
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import type { P04AuthorizationApi } from '../src/authz/authorization.service.js';
import type { StaffRequest } from '../src/auth/http.js';
import { p046Columns } from '../src/catalog/columns.js';
import {
  createDirectory, createItem, publishDirectory, publishFixedPrice, publishItem,
  readCatalogRevision,
} from '../src/catalog/index.js';
import type { CatalogClient } from '../src/catalog/contracts.js';
import { commandFor } from '../src/catalog-management/commands.js';
import { readManagement } from '../src/catalog-management/reads.js';
import { CatalogManagementRunner } from '../src/catalog-management/runner.js';
import {
  createRule, publishPolicy, publishRule, readPricingInput, readPricingInputV2,
} from '../src/pricing/repository/index.js';
import {
  configurationIntegration, createConfigurationFixture, createSyntheticCity,
} from './configuration-fixture.js';
import { startP07Database } from './p07-fixture.js';

const MIGRATION_022 = '20261123000100_request_intake_foundation';
const MIGRATION_045 = '20261209000100_staff_pwa_core';
const MIGRATION_046 = '20261210000100_p04_ext_warranty_markup_referral';

interface Pre046Handle {
  readonly runtime: Pool;
  readonly reviewer: string;
  readonly cityId: string;
  readonly cityVersionId: string;
  inTransaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function openPre046Snapshot(kind: 'S0' | 'S3' | '044' | '045'): Promise<Pre046Handle> {
  if (kind === 'S0' || kind === 'S3') {
    const f = await createConfigurationFixture(kind === 'S0' ? { capBefore: MIGRATION_022 } : {});
    try {
      const city = await createSyntheticCity(f);
      return {
        runtime: f.runtime,
        reviewer: f.reviewer,
        cityId: city.id,
        cityVersionId: city.versionId,
        inTransaction: (run) => f.inTransaction((c) => run(c as unknown as PoolClient)),
        close: () => f.close(),
      };
    } catch (error) {
      await f.close().catch(() => undefined);
      throw error;
    }
  }
  const stopBefore = kind === '044' ? MIGRATION_045 : MIGRATION_046;
  const f = await startP07Database({ stopBefore });
  return {
    runtime: f.runtime,
    reviewer: f.staffId,
    cityId: f.cityId,
    cityVersionId: f.cityVersionId,
    inTransaction: (run) => f.asRuntime(run),
    close: () => f.close(),
  };
}

function makeRunner(handle: Pre046Handle): CatalogManagementRunner {
  const auth: P04AuthorizationApi = {
    withP04: (_proof, _mode, _caps, target, run) =>
      handle.inTransaction((client) => run({
        staffId: handle.reviewer,
        client,
        target,
        cityIds: null,
        recheck: () => Promise.resolve(),
      })),
  };
  return new CatalogManagementRunner(auth);
}

async function dbAt(pool: Pool, offsetMs = 0): Promise<string> {
  const { rows } = await pool.query<{ at: Date }>(
    `SELECT date_trunc('milliseconds', clock_timestamp()) + $1::integer * interval '1 millisecond' AS at`,
    [offsetMs],
  );
  const row = rows[0];
  if (row === undefined) { throw new Error('Missing DB clock'); }
  return row.at.toISOString();
}

async function waitAt(pool: Pool, at: string): Promise<void> {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    if ((await dbAt(pool)) >= at) { return; }
    await delay(15);
  }
  throw new Error(`DB clock did not reach ${at}`);
}

configurationIntegration('P04-EXT pre-046 compatibility and p046Columns detection', () => {
  it.each(['S0', 'S3', '044', '045'] as const)(
    'serves compatibility defaults and rejects non-default P04-EXT writes with SCHEMA_UPGRADE_REQUIRED -> 409 on %s',
    async (snapshot) => {
      const handle = await openPre046Snapshot(snapshot);
      try {
        const tx = <T>(fn: (c: CatalogClient) => Promise<T>): Promise<T> =>
          handle.inTransaction((client) => fn(client));

        expect(await tx((c) => p046Columns(c))).toEqual({
          itemWarranty: false, ruleShowcase: false, policyP04Ext: false,
        });

        const codeSuffix = randomUUID().slice(0, 8);
        const validFrom = await dbAt(handle.runtime, 1_200);
        const seeded = await tx(async (c) => {
          const catDraft = await createDirectory(c, handle.reviewer, {
            kind: 'CATEGORY', code: `pre046-cat-${codeSuffix}`,
          });
          const cat = await publishDirectory(c, handle.reviewer, {
            id: catDraft.id, expectedVersion: catDraft.version, title: 'Pre-046 category',
          });
          const workDraft = await createItem(c, handle.reviewer, {
            kind: 'WORK', code: `pre046-work-${codeSuffix}`, unit: 'visit', categoryId: cat.id,
          });
          // Default write succeeds cleanly on pre-046.
          const workPub = await publishItem(c, handle.reviewer, {
            id: workDraft.id, expectedVersion: workDraft.version, kind: 'WORK',
            title: 'Pre-046 work', durationMinutes: 30, technicianVisible: true, publicVisible: true,
            complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
          });
          const pricePub = await publishFixedPrice(c, handle.reviewer, {
            cityId: handle.cityId, itemId: workDraft.id, expectedVersion: 0,
            validFrom, amountMinor: '25000', currency: 'RUB', sourceRef: 'review://pre-046/price',
          });
          const ruleDraft = await createRule(c, handle.reviewer, {
            code: `pre046-disc-${codeSuffix}`, kind: 'DISCOUNT',
          });
          const rulePub = await publishRule(c, handle.reviewer, {
            cityId: handle.cityId, ruleId: ruleDraft.id, expectedVersion: 0,
            validFrom, sourceRef: 'review://pre-046/rule', kind: 'DISCOUNT',
            title: 'Pre-046 discount', method: 'FIXED', base: 'ORDER_BASE',
            currency: 'RUB', fixedMinor: '1000', categoryIds: [],
            showcaseButtonEnabled: false, showcaseButtonOrder: null,
          });
          const policyPub = await publishPolicy(c, handle.reviewer, {
            cityId: handle.cityId, expectedVersion: 0, validFrom, sourceRef: 'review://pre-046/policy',
            currency: 'RUB', taxDisplay: 'Без НДС', roundingMode: 'HALF_UP',
            units: { visit: 0 }, maxManualDeltaMinor: '0', priorities: [], compatibilities: [],
            warrantyMinMonths: null, warrantyMaxMonths: null, maxMasterMarkupBps: 0,
            itemRoundingStepMinor: '1', referralEnabled: false, referralRewardMode: 'BONUS_WALLET',
            referralFriendDiscountMinor: '0', referralReferrerRewardMinor: '0',
            referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
          });
          return { cat, workDraft, workPub, pricePub, ruleDraft, rulePub, policyPub };
        });

        // Reads return compatibility defaults.
        const itemRevision = await tx((c) => readCatalogRevision(c, {
          type: 'item', id: seeded.workDraft.id, revisionId: seeded.workPub.revisionId,
        }));
        expect(itemRevision).toMatchObject({
          complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
        });

        const itemDto = await tx((c) => readManagement(c, 'itemVersion', {
          id: seeded.workDraft.id, versionId: seeded.workPub.revisionId,
        }, '', null));
        expect(itemDto).toMatchObject({
          complexityTier: null, warrantyMode: 'NONE', warrantyMonths: null,
        });

        const ruleDto = await tx((c) => readManagement(c, 'ruleVersionGet', {
          cityId: handle.cityId, ruleId: seeded.ruleDraft.id, versionId: seeded.rulePub.revisionId,
        }, '', null));
        expect(ruleDto).toMatchObject({
          showcaseButtonEnabled: false, showcaseButtonOrder: null,
        });

        const policyDto = await tx((c) => readManagement(c, 'policyGet', {
          cityId: handle.cityId, versionId: seeded.policyPub.revisionId,
        }, '', null));
        expect(policyDto).toMatchObject({
          warrantyMinMonths: null,
          warrantyMaxMonths: null,
          maxMasterMarkupBps: 0,
          itemRoundingStepMinor: '1',
          referralEnabled: false,
          referralRewardMode: 'BONUS_WALLET',
          referralFriendDiscountMinor: '0',
          referralReferrerRewardMinor: '0',
          referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
        });

        // readPricingInput stays strict v1; readPricingInputV2 projects pre-046 defaults.
        await waitAt(handle.runtime, validFrom);
        const pricingReq = {
          calculationId: randomUUID(),
          cityId: handle.cityId,
          cityVersionId: handle.cityVersionId,
          tariffAt: validFrom,
          express: false,
          selections: [{ lineId: randomUUID(), itemId: seeded.workDraft.id, unit: 'visit', quantity: '1' }],
          adjustments: [],
          evidence: [],
          visibility: 'TECHNICIAN' as const,
        };
        const v1 = await tx((c) => readPricingInput(c, pricingReq));
        expect(Object.keys(v1.policy)).not.toContain('maxMasterMarkupBps');
        expect(Object.keys(v1.rules[0] ?? {})).not.toContain('showcaseButtonEnabled');

        const v2 = await tx((c) => readPricingInputV2(c, pricingReq));
        expect(v2.policy).toMatchObject({
          warrantyMinMonths: null,
          warrantyMaxMonths: null,
          maxMasterMarkupBps: 0,
          itemRoundingStepMinor: '1',
          referralEnabled: false,
          referralRewardMode: 'BONUS_WALLET',
          referralFriendDiscountMinor: '0',
          referralReferrerRewardMinor: '0',
          referralSameAddressPolicy: 'WALLET_FREE_CASHBACK_REVIEW',
        });
        expect(v2.rules[0]).toMatchObject({ showcaseButtonEnabled: false, showcaseButtonOrder: null });

        // Non-default P04-EXT writes fail closed with CatalogError('SCHEMA_UPGRADE_REQUIRED').
        await expect(tx((c) => publishItem(c, handle.reviewer, {
          id: seeded.workDraft.id, expectedVersion: seeded.workPub.version, kind: 'WORK',
          title: 'Upgrade needed', durationMinutes: 30, technicianVisible: true, publicVisible: true,
          complexityTier: 'COMPLEX', warrantyMode: 'MONTHS', warrantyMonths: 12,
        }))).rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

        const secondRule = await tx((c) => createRule(c, handle.reviewer, {
          code: `pre046-show-${codeSuffix}`, kind: 'DISCOUNT',
        }));
        await expect(tx((c) => publishRule(c, handle.reviewer, {
          cityId: handle.cityId, ruleId: secondRule.id, expectedVersion: 0,
          validFrom, sourceRef: 'review://pre-046/rule', kind: 'DISCOUNT',
          title: 'Showcase discount', method: 'RATE', base: 'ORDER_BASE',
          currency: 'RUB', rateBps: 500, categoryIds: [],
          showcaseButtonEnabled: true, showcaseButtonOrder: 1,
        }))).rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

        await expect(tx((c) => publishPolicy(c, handle.reviewer, {
          cityId: handle.cityId, expectedVersion: seeded.policyPub.version,
          validFrom: new Date(Date.parse(validFrom) + 10_000).toISOString(),
          sourceRef: 'review://pre-046/policy', currency: 'RUB', taxDisplay: 'Без НДС',
          roundingMode: 'HALF_UP', units: { visit: 0 }, maxManualDeltaMinor: '0',
          priorities: [], compatibilities: [], maxMasterMarkupBps: 1500,
        }))).rejects.toMatchObject({ code: 'SCHEMA_UPGRADE_REQUIRED' });

        // CatalogManagementRunner maps SCHEMA_UPGRADE_REQUIRED to 409 ConflictException.
        const runner = makeRunner(handle);
        const req = (body: unknown, version: number): StaffRequest => ({
          rawHeaders: ['idempotency-key', randomUUID(), 'if-match', `"p04-v${String(version)}"`],
          body,
        }) as unknown as StaffRequest;

        await expect(runner.execute(
          { kind: 'staff-web', token: 't' },
          commandFor(req({
            kind: 'WORK', title: 'Blocked', durationMinutes: 30, technicianVisible: true, publicVisible: true,
            warrantyMode: 'MONTHS', warrantyMonths: 6,
          }, seeded.workPub.version), 'itemPublish', { id: seeded.workDraft.id }),
        )).rejects.toBeInstanceOf(ConflictException);

        await expect(runner.execute(
          { kind: 'staff-web', token: 't' },
          commandFor(req({
            kind: 'DISCOUNT', title: 'Blocked showcase', method: 'FIXED', base: 'ORDER_BASE',
            currency: 'RUB', fixedMinor: '500', categoryIds: [], validFrom, sourceRef: 'review://pre-046',
            showcaseButtonEnabled: true, showcaseButtonOrder: 2,
          }, 0), 'ruleVersionPublish', { cityId: handle.cityId, ruleId: secondRule.id }),
        )).rejects.toBeInstanceOf(ConflictException);

        // GET /pricing/cities/{cityId}/rules?showcaseOnly=true on pre-046
        const showcasePage = await runner.read(
          { kind: 'staff-web', token: 't' },
          'cityRules',
          { cityId: handle.cityId },
          '?showcaseOnly=true',
        );
        expect(showcasePage).toEqual({ items: [], pageInfo: { nextCursor: null } });

        await expect(runner.read(
          { kind: 'staff-web', token: 't' },
          'cityRules',
          { cityId: randomUUID() },
          '?showcaseOnly=true',
        )).rejects.toBeInstanceOf(NotFoundException);
      } finally {
        await handle.close();
      }
    },
    90_000,
  );

  it('does not cache false on 045 and caches true on the same pool once 046 is applied', async () => {
    const f = await startP07Database({ stopBefore: MIGRATION_046 });
    try {
      const spy = vi.spyOn(f.runtime, 'query');
      try {
        expect(await p046Columns(f.runtime)).toEqual({
          itemWarranty: false, ruleShowcase: false, policyP04Ext: false,
        });
        expect(await p046Columns(f.runtime)).toEqual({
          itemWarranty: false, ruleShowcase: false, policyP04Ext: false,
        });
        expect(spy).toHaveBeenCalledTimes(2);

        const applied = await f.continueChain();
        expect(applied).toEqual([MIGRATION_046]);

        const firstTrue = await p046Columns(f.runtime);
        expect(firstTrue).toEqual({ itemWarranty: true, ruleShowcase: true, policyP04Ext: true });
        expect(spy).toHaveBeenCalledTimes(3);

        const secondTrue = await p046Columns(f.runtime);
        expect(secondTrue).toBe(firstTrue);
        expect(spy).toHaveBeenCalledTimes(3);
      } finally {
        spy.mockRestore();
      }
    } finally {
      await f.close();
    }
  }, 90_000);
});
