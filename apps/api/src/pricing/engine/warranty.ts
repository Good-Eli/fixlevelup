import type { OrderWarrantyInput, OrderWarrantyResult, WarrantyItemInput } from './contracts.js';
import { compare, fail } from './validation.js';

const ACTOR_ROLES = ['TECHNICIAN', 'MANAGER', 'ADMIN'] as const;

function isSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max;
}

function validatePolicyCorridor(minMonths: number | null, maxMonths: number | null): void {
  if (minMonths === null && maxMonths === null) { return; }
  if (!isSafeInt(minMonths, 1, 60) || !isSafeInt(maxMonths, 1, 60) || minMonths > maxMonths) {
    fail('INVALID_INPUT', 'policy');
  }
}

function validateItem(item: WarrantyItemInput): void {
  if (typeof item.itemVersionId !== 'string' || item.itemVersionId.length === 0) {
    fail('INVALID_INPUT', 'completedItems');
  }
  const mode: unknown = item.warrantyMode;
  if (mode === 'NONE') {
    if (item.warrantyMonths !== null) { fail('INVALID_INPUT', 'completedItems'); }
    return;
  }
  if (mode === 'MONTHS') {
    if (item.kind !== 'WORK' || !isSafeInt(item.warrantyMonths, 1, 60)) {
      fail('INVALID_INPUT', 'completedItems');
    }
    return;
  }
  fail('INVALID_INPUT', 'completedItems');
}

function validateOverrideReason(reason: string | null | undefined): void {
  if (typeof reason !== 'string') { fail('INVALID_INPUT', 'overrideReason'); }
  const trimmed = reason.trim();
  if (trimmed.length === 0 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(trimmed) || Array.from(trimmed).length > 500) {
    fail('INVALID_INPUT', 'overrideReason');
  }
}

/**
 * Deterministic order warranty calculation and manual corridor validation (`D120`).
 */
export function resolveOrderWarranty(input: OrderWarrantyInput): OrderWarrantyResult {
  const overrideMonths = input.overrideMonths ?? null;
  if (overrideMonths !== null && !isSafeInt(overrideMonths, 0, 60)) {
    fail('INVALID_INPUT', 'overrideMonths');
  }
  if (input.overrideActorRole !== undefined && input.overrideActorRole !== null
      && !ACTOR_ROLES.includes(input.overrideActorRole)) {
    fail('INVALID_INPUT', 'overrideActorRole');
  }

  const { warrantyMinMonths, warrantyMaxMonths } = input.policy;
  validatePolicyCorridor(warrantyMinMonths, warrantyMaxMonths);

  let best: (WarrantyItemInput & { readonly warrantyMonths: number }) | null = null;
  for (const item of input.completedItems) {
    validateItem(item);
    if (item.kind === 'WORK' && item.warrantyMode === 'MONTHS' && item.warrantyMonths !== null) {
      if (best === null
          || item.warrantyMonths > best.warrantyMonths
          || (item.warrantyMonths === best.warrantyMonths && compare(item.itemVersionId, best.itemVersionId) < 0)) {
        best = { ...item, warrantyMonths: item.warrantyMonths };
      }
    }
  }

  if (best === null) {
    if (overrideMonths !== null && overrideMonths !== 0) {
      fail('WARRANTY_NOT_APPLICABLE_WITHOUT_WORK', 'overrideMonths');
    }
    return Object.freeze({
      hasWarranty: false,
      autoWarrantyMonths: 0,
      finalWarrantyMonths: 0,
      sourceItemVersionId: null,
      overridden: false,
      corridorMinMonths: warrantyMinMonths,
      corridorMaxMonths: warrantyMaxMonths,
    });
  }

  const autoWarrantyMonths = best.warrantyMonths;
  if (overrideMonths === null || overrideMonths === autoWarrantyMonths) {
    return Object.freeze({
      hasWarranty: autoWarrantyMonths > 0,
      autoWarrantyMonths,
      finalWarrantyMonths: autoWarrantyMonths,
      sourceItemVersionId: best.itemVersionId,
      overridden: false,
      corridorMinMonths: warrantyMinMonths,
      corridorMaxMonths: warrantyMaxMonths,
    });
  }

  validateOverrideReason(input.overrideReason);
  if (warrantyMinMonths === null || warrantyMaxMonths === null) {
    fail('WARRANTY_POLICY_NOT_CONFIGURED', 'policy');
  }
  if (overrideMonths < warrantyMinMonths || overrideMonths > warrantyMaxMonths) {
    fail('WARRANTY_OUT_OF_RANGE', 'overrideMonths');
  }

  return Object.freeze({
    hasWarranty: overrideMonths > 0,
    autoWarrantyMonths,
    finalWarrantyMonths: overrideMonths,
    sourceItemVersionId: best.itemVersionId,
    overridden: true,
    corridorMinMonths: warrantyMinMonths,
    corridorMaxMonths: warrantyMaxMonths,
  });
}
