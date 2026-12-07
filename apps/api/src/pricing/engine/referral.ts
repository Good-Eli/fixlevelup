import { createHash } from 'node:crypto';
import { canonicalPricingJson } from '../codec/json.js';
import type { PricingPolicyV2, ReferralPolicySnapshot } from './contracts.js';
import { BIGINT_MAX, fail } from './validation.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REWARD_MODES = ['BONUS_WALLET', 'CASHBACK_PAYOUT'] as const;
const ADDRESS_POLICIES = ['WALLET_FREE_CASHBACK_REVIEW', 'ALLOW_BOTH', 'FORCE_WALLET_ON_MATCH'] as const;

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length !== 36 || !UUID.test(value)) {
    fail('INVALID_INPUT', field);
  }
  return value.toLowerCase();
}

function currency(value: unknown): string {
  if (typeof value !== 'string' || value.length !== 3 || !/^[A-Z]{3}$/u.test(value)) {
    fail('INVALID_INPUT', 'currency');
  }
  return value;
}

function minor(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 19 || !/^(?:0|[1-9][0-9]*)(?![\s\S])/u.test(value)
      || BigInt(value) > BIGINT_MAX) {
    fail('INVALID_INPUT', field);
  }
  return value;
}

/**
 * Immutable referral policy promise snapshot taken at friend request submission (`D123`).
 * Returns `null` when `policy.referralEnabled === false`.
 */
export function buildReferralPolicySnapshot(policy: PricingPolicyV2): ReferralPolicySnapshot | null {
  if (!policy.referralEnabled) {
    return null;
  }
  if (!REWARD_MODES.includes(policy.referralRewardMode)) {
    fail('INVALID_INPUT', 'referralRewardMode');
  }
  if (!ADDRESS_POLICIES.includes(policy.referralSameAddressPolicy)) {
    fail('INVALID_INPUT', 'referralSameAddressPolicy');
  }

  const payload = {
    schemaVersion: 1 as const,
    policyVersionId: uuid(policy.id, 'policyVersionId'),
    cityId: uuid(policy.cityId, 'cityId'),
    currency: currency(policy.currency),
    rewardMode: policy.referralRewardMode,
    friendDiscountMinor: minor(policy.referralFriendDiscountMinor, 'referralFriendDiscountMinor'),
    referrerRewardMinor: minor(policy.referralReferrerRewardMinor, 'referralReferrerRewardMinor'),
    sameAddressPolicy: policy.referralSameAddressPolicy,
  };
  if (payload.friendDiscountMinor === '0' && payload.referrerRewardMinor === '0') {
    fail('INVALID_INPUT', 'referralEnabled');
  }
  const snapshotSha256 = createHash('sha256')
    .update(canonicalPricingJson(payload), 'utf8')
    .digest('hex');

  return Object.freeze({ ...payload, snapshotSha256 });
}
