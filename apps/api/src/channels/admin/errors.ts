import { HttpException } from '@nestjs/common';
import type { ChannelEvidenceFailure, ReadinessBlocker } from './types.js';

/**
 * P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`): the administrative contour re-exports the shared
 * `RequestFailure` of the R-safe `common/` layer. Both `channels/admin` and
 * `requests/intake/errors.ts` point at the SAME class, so `error instanceof RequestFailure`
 * holds on either side while `channels/admin` never imports the release-prohibited
 * `src/requests` subtree.
 */
export { RequestFailure, deny } from '../../common/request-failure.js';
export type { RequestFailureCode } from '../../common/request-failure.js';

/**
 * P07-ADM refusal codes (docs/P07-06-CONTRACT.md §7). They are deliberately NOT part of
 * `RequestFailureCode`: the administrative contour never mixes its codes with the request
 * domain. The class extends `HttpException` so that `AuthorizationService.transaction()`
 * rolls the whole transaction back and lets the refusal through unchanged (any other
 * error class would be flattened to `500`).
 */
export const CHANNEL_ADMIN_STATUS: Readonly<Record<ChannelEvidenceFailure, number>> = Object.freeze({
  CHANNEL_EVIDENCE_MISSING: 409,
  CHANNEL_EVIDENCE_STALE: 409,
  CHANNEL_EVIDENCE_CONFLICT: 409,
  CHANNEL_MAINTENANCE_CONFLICT: 409,
  CHANNEL_LAST_OFFER_GUARD: 409,
  PRECONDITION_REQUIRED: 428,
  PRECONDITION_FAILED: 412,
  CHANNEL_EVIDENCE_FORBIDDEN: 403,
  CHANNEL_EVIDENCE_NOT_FOUND: 404,
  CHANNEL_EVIDENCE_INVALID: 400,
});

export class ChannelAdminFailure extends HttpException {
  constructor(readonly code: ChannelEvidenceFailure, readonly blockers?: readonly ReadinessBlocker[]) {
    super(code, CHANNEL_ADMIN_STATUS[code]);
    this.name = 'ChannelAdminFailure';
  }
}

export function refuse(code: ChannelEvidenceFailure, blockers?: readonly ReadinessBlocker[]): never {
  throw new ChannelAdminFailure(code, blockers);
}

export function isChannelEvidenceFailure(value: unknown): value is ChannelEvidenceFailure {
  return typeof value === 'string' && Object.hasOwn(CHANNEL_ADMIN_STATUS, value);
}
