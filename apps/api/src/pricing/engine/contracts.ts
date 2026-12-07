export type PricingErrorCode =
  | 'INVALID_INPUT' | 'PRICING_NOT_CONFIGURED' | 'PRICE_NOT_CONFIGURED'
  | 'PRICING_CONFIGURATION_AMBIGUOUS' | 'ADJUSTMENT_NOT_AUTHORIZED'
  | 'OVERFLOW' | 'NEGATIVE_TOTAL'
  | 'MASTER_MARKUP_EXCEEDS_LIMIT' | 'SHOWCASE_DISCOUNT_NOT_ALLOWED'
  | 'WARRANTY_POLICY_NOT_CONFIGURED' | 'WARRANTY_OUT_OF_RANGE'
  | 'WARRANTY_NOT_APPLICABLE_WITHOUT_WORK';

export class PricingError extends Error {
  constructor(readonly code: PricingErrorCode, readonly field?: string) {
    super(field === undefined ? code : `${code}: ${field}`);
    this.name = 'PricingError';
  }
}

type Instant = string;
type Minor = string;
type Id = string;
export type PricingItemKind = 'TRAVEL' | 'DIAGNOSTICS' | 'WORK' | 'MATERIAL' | 'PART';
export type PricingRuleKind = 'EVENING' | 'NIGHT' | 'EXPRESS' | 'SURCHARGE' | 'DISCOUNT';
export type PricingRuleBase = 'WORKS' | 'WORKS_AND_PARTS' | 'ORDER_BASE';
export type PricingRoundingMode = 'HALF_UP' | 'DOWN';

export interface PricingContext {
  readonly calculationId: Id;
  readonly cityId: Id;
  readonly cityVersionId: Id;
  readonly timezone: string;
  readonly pricingAt: Instant;
  readonly tariffAt: Instant;
  readonly localAt: string;
  readonly utcOffsetSeconds: number;
  readonly express: boolean;
}

interface EffectiveSource {
  readonly id: Id;
  readonly cityId: Id;
  readonly cityVersionId: Id;
  readonly validFrom: Instant;
  readonly effectiveUntil: Instant | null;
}

export interface PricingPriority {
  readonly ruleId: Id;
  readonly priority: number;
}

export interface PricingCompatibility {
  readonly leftRuleId: Id;
  readonly rightRuleId: Id;
}

export interface PricingPolicy extends EffectiveSource {
  readonly currency: string;
  readonly taxDisplay: string;
  readonly roundingMode: PricingRoundingMode;
  readonly units: Readonly<Record<string, number>>;
  readonly maxManualDeltaMinor: Minor;
  readonly priorities: readonly PricingPriority[];
  readonly compatibilities: readonly PricingCompatibility[];
}

export interface PricingFixedPrice extends EffectiveSource {
  readonly itemId: Id;
  /** The item revision reviewed with this price; not necessarily current. */
  readonly itemVersionId: Id;
  readonly amountMinor: Minor;
  readonly currency: string;
  readonly zeroBasis: string | null;
}

export interface PricingItem {
  readonly lineId: Id;
  readonly itemId: Id;
  readonly itemVersionId: Id;
  readonly kind: PricingItemKind;
  readonly categoryId: Id | null;
  readonly unit: string;
  readonly title: string;
  readonly quantity: string;
  readonly price: PricingFixedPrice;
}

export interface PricingRule extends EffectiveSource {
  readonly ruleId: Id;
  readonly kind: PricingRuleKind;
  readonly title: string;
  readonly currency: string;
  readonly method: 'FIXED' | 'RATE';
  readonly base: PricingRuleBase;
  readonly fixedMinor: Minor | null;
  readonly rateBps: number | null;
  readonly minBase: Minor | null;
  readonly maxBase: Minor | null;
  readonly minDelta: Minor | null;
  readonly maxDelta: Minor | null;
  readonly startMinute: number | null;
  readonly endMinute: number | null;
  readonly wrapsMidnight: boolean | null;
  readonly categoryIds: readonly Id[];
}

export interface PricingAdjustment {
  readonly id: Id;
  readonly ruleId: Id;
  readonly reason: string;
}

export interface PricingEvidence {
  readonly id: Id;
  readonly calculationId: Id;
  readonly adjustmentId: Id;
  readonly cityId: Id;
  readonly policyVersionId: Id;
  readonly ruleVersionId: Id;
  readonly currency: string;
  readonly baseMinor: Minor;
  readonly appliedMinor: Minor;
  readonly decision: 'WITHIN_LIMIT' | 'OVER_LIMIT_APPROVED';
  readonly actorId: Id;
  readonly reason: string;
}

/** Resolved by a trusted server boundary. Never deserialize a caller's authority into this type. */
export interface PricingInput {
  readonly context: PricingContext;
  readonly policy: PricingPolicy;
  readonly items: readonly PricingItem[];
  readonly rules: readonly PricingRule[];
  readonly adjustments: readonly PricingAdjustment[];
  readonly evidence: readonly PricingEvidence[];
}

export type PricingItemComponent = 'travel' | 'diagnostics' | 'works' | 'parts';
export type PricingRuleComponent = 'timeSurcharge' | 'expressSurcharge' | 'approvedSurcharges' | 'approvedDiscounts';
export type PricingComponent = PricingItemComponent | PricingRuleComponent;
export type PricingBreakdown = Readonly<Record<PricingComponent, Minor>>;

interface PricingLineMagnitudes {
  readonly ordinal: number;
  readonly key: string;
  readonly appliedMinor: Minor;
  readonly rawNumerator: string;
  readonly denominator: string;
  readonly roundedMinor: Minor;
}

export interface PricingItemLine extends PricingLineMagnitudes {
  readonly source: 'ITEM';
  readonly component: PricingItemComponent;
  readonly lineId: Id;
  readonly itemId: Id;
  readonly itemVersionId: Id;
  readonly priceVersionId: Id;
  readonly priceReviewedItemVersionId: Id;
  readonly unitPriceMinor: Minor;
  readonly zeroBasis: string | null;
}

export interface PricingRuleLine extends PricingLineMagnitudes {
  readonly source: 'RULE';
  readonly component: PricingRuleComponent;
  readonly ruleId: Id;
  readonly ruleVersionId: Id;
  readonly adjustmentId: Id | null;
  readonly evidenceId: Id | null;
  readonly reason: string | null;
  readonly matchingLineIds: readonly Id[];
  readonly baseMinor: Minor;
  readonly cappedMinor: Minor;
}

export type PricingLine = PricingItemLine | PricingRuleLine;

export interface PricingResult {
  readonly input: PricingInput;
  readonly lines: readonly PricingLine[];
  readonly breakdown: PricingBreakdown;
  readonly totalMinor: Minor;
}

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
  readonly maxMasterMarkupBps: number;
  readonly itemRoundingStepMinor: ItemRoundingStepMinor;
  readonly referralEnabled: boolean;
  readonly referralRewardMode: ReferralRewardMode;
  readonly referralFriendDiscountMinor: Minor;
  readonly referralReferrerRewardMinor: Minor;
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
  /** Hidden pre-visit technician markup (0..policy.maxMasterMarkupBps). */
  readonly masterMarkupBps: number;
  /** Rule IDs of admin-configured showcase discounts (kind='DISCOUNT', showcaseButtonEnabled=true). */
  readonly showcaseDiscountRuleIds: readonly Id[];
  /** Other manual adjustments (SURCHARGE / non-showcase rules with mandatory PricingEvidence). */
  readonly adjustments: readonly PricingAdjustment[];
  readonly evidence: readonly PricingEvidence[];
  /** Instant friend referral discount from immutable request snapshot (>= 0). */
  readonly referralDiscountMinor: Minor;
  /** Bonus wallet redemption (>= 0). */
  readonly bonusWalletRedeemMinor: Minor;
}

export type PricingRuleComponentV2 = PricingRuleComponent | 'showcaseDiscounts';

export interface PricingItemLineV2 extends PricingItemLine {
  readonly catalogBaseMinor: Minor;
  readonly masterMarkupBps: number;
  readonly rawMarkedUpMinor: Minor;
  /** Signed BigInt.toString(): "2500", "0", "-1500" (no leading "+"). */
  readonly roundingDeltaMinor: string;
}

export interface PricingRuleLineV2 extends Omit<PricingRuleLine, 'component'> {
  readonly component: PricingRuleComponentV2;
  readonly showcase: boolean;
  readonly label: string;
}

export type PricingLineV2 = PricingItemLineV2 | PricingRuleLineV2;

export interface PricingBreakdownV2 extends PricingBreakdown {
  readonly catalogSubtotalMinor: Minor;
  readonly masterMarkupTotalMinor: Minor;
  /** Signed BigInt.toString(). */
  readonly roundingTotalMinor: string;
  readonly presentedSubtotalMinor: Minor;
  readonly preDiscountSubtotalMinor: Minor;
  readonly showcaseDiscounts: Minor;
  readonly referralDiscountMinor: Minor;
  readonly bonusWalletRedeemMinor: Minor;
  readonly floorClampedMinor: Minor;
}

export interface PricingResultV2 {
  readonly input: PricingInputV2;
  readonly lines: readonly PricingLineV2[];
  readonly breakdown: PricingBreakdownV2;
  readonly totalMinor: Minor;
}

export type ClientQuoteDiscountKind = 'SHOWCASE' | 'APPROVED' | 'REFERRAL' | 'BONUS_WALLET';

export interface ClientQuoteItemV2 {
  readonly lineId: Id;
  readonly itemId: Id;
  readonly kind: PricingItemKind;
  readonly component: PricingItemComponent;
  readonly title: string;
  readonly unit: string;
  readonly quantity: string;
  readonly presentedMinor: Minor;
}

export interface ClientQuoteDiscountV2 {
  readonly label: string;
  readonly amountMinor: Minor;
  readonly kind: ClientQuoteDiscountKind;
}

export interface ClientQuoteProjectionV2 {
  readonly calculationId: Id;
  readonly cityId: Id;
  readonly currency: string;
  readonly taxDisplay: string;
  readonly items: readonly ClientQuoteItemV2[];
  readonly timeSurchargeMinor: Minor;
  readonly expressSurchargeMinor: Minor;
  readonly approvedSurchargesMinor: Minor;
  readonly preDiscountSubtotalMinor: Minor;
  readonly discounts: readonly ClientQuoteDiscountV2[];
  readonly totalSavingsMinor: Minor;
  readonly totalMinor: Minor;
}

export interface WarrantyItemInput {
  readonly itemId: Id;
  readonly itemVersionId: Id;
  readonly kind: PricingItemKind;
  readonly complexityTier: ComplexityTier | null;
  readonly warrantyMode: WarrantyMode;
  readonly warrantyMonths: number | null;
}

export interface OrderWarrantyInput {
  readonly policy: Pick<PricingPolicyV2, 'id' | 'warrantyMinMonths' | 'warrantyMaxMonths'>;
  readonly completedItems: readonly WarrantyItemInput[];
  readonly overrideMonths?: number | null | undefined;
  readonly overrideActorRole?: 'TECHNICIAN' | 'MANAGER' | 'ADMIN' | null | undefined;
  readonly overrideReason?: string | null | undefined;
}

export interface OrderWarrantyResult {
  readonly hasWarranty: boolean;
  readonly autoWarrantyMonths: number;
  readonly finalWarrantyMonths: number;
  readonly sourceItemVersionId: Id | null;
  readonly overridden: boolean;
  readonly corridorMinMonths: number | null;
  readonly corridorMaxMonths: number | null;
}

export interface ReferralPolicySnapshot {
  readonly schemaVersion: 1;
  readonly policyVersionId: Id;
  readonly cityId: Id;
  readonly currency: string;
  readonly rewardMode: ReferralRewardMode;
  readonly friendDiscountMinor: Minor;
  readonly referrerRewardMinor: Minor;
  readonly sameAddressPolicy: ReferralSameAddressPolicy;
  readonly snapshotSha256: string;
}
