/**
 * P07-ADAPTER-CORE §1.4 (`AC-P0-1`, `CS-3`) · the shared request-domain refusal.
 *
 * The class lives here — in the R-safe `common/` layer — so that the administrative channel
 * contour (`src/channels/admin`) and the request intake (`src/requests/intake`) share ONE
 * class identity without the admin contour importing the (release-prohibited) `src/requests`
 * subtree. `src/requests/intake/errors.ts` re-exports this module unchanged, so
 * `error instanceof RequestFailure` keeps working across both sides.
 *
 * Only `@nestjs/common` is imported here: no `requests/`, `notifications/`, `channels/` or
 * `history/` module may ever be pulled into the release composition through this file.
 */
import { HttpException } from '@nestjs/common';

export type RequestFailureCode = 'INVALID_REQUEST' | 'UNPROCESSABLE' | 'NOT_FOUND' | 'NOT_READY' | 'FORBIDDEN'
  | 'CONFLICT' | 'CITY_CONTEXT_STALE' | 'CONSENT_REQUIRED' | 'FORM_ALREADY_SUBMITTED' | 'IDEMPOTENCY_KEY_REUSED'
  | 'REQUEST_RULES_UNAVAILABLE' | 'CHANNEL_OPTIONS_CHANGED' | 'CHANNEL_OFFER_DISABLED' | 'CHANNEL_NOT_READY'
  | 'PRECONDITION_REQUIRED' | 'PRECONDITION_FAILED' | 'COVERAGE_ASSESSMENT_STALE' | 'DEPENDENCY_UNAVAILABLE'
  | 'BODY_TOO_LARGE' | 'QUOTA'
  // P07-01: channel identity, proof and origin (docs/P07-CORE-CONTRACT.md §11).
  | 'CHANNEL_PROOF_REQUIRED' | 'CHANNEL_PROOF_STALE' | 'CHANNEL_ORIGIN_REQUIRED' | 'IDENTITY_CONFLICT'
  | 'BINDING_REVOKED' | 'HISTORY_NOT_AVAILABLE'
  // P07-03a: the public outcomes of a web channel link (docs/P07-03-CONTRACT.md §2).
  // `LINK_SESSION_MISMATCH` is NOT here on purpose: it stays an internal journal
  // marker, so a foreign link and a missing one are indistinguishable (NOT_FOUND).
  | 'LINK_EXPIRED' | 'LINK_ALREADY_USED' | 'LINK_CLAIM_REQUIRED' | 'LINK_CONFIRMATION_REQUIRED'
  | 'LINK_CANDIDATE_CHANGED'
  // P07-04: history groups, invitations and client file reading (docs/P07-04-CONTRACT.md §9).
  | 'GROUP_CONFLICT' | 'ALREADY_IN_GROUP' | 'INVITATION_INVALID' | 'INVITATION_SUPERSEDED'
  | 'STALE_CLAIM' | 'ACCESS_LIMIT'
  // P07-05: notifications, messages & callbacks (docs/P07-05-CONTRACT.md §8).
  | 'CALLBACK_ALREADY_OPEN' | 'INQUIRY_ALREADY_OPEN' | 'CALLBACK_PERMISSION_LOST' | 'RESERVE_UNAVAILABLE';

const STATUS: Record<RequestFailureCode, number> = {
  INVALID_REQUEST: 400, UNPROCESSABLE: 422, NOT_FOUND: 404, NOT_READY: 503, FORBIDDEN: 403,
  CONFLICT: 409, CITY_CONTEXT_STALE: 409, CONSENT_REQUIRED: 409, FORM_ALREADY_SUBMITTED: 409,
  IDEMPOTENCY_KEY_REUSED: 409, REQUEST_RULES_UNAVAILABLE: 503, CHANNEL_OPTIONS_CHANGED: 409,
  CHANNEL_OFFER_DISABLED: 409, CHANNEL_NOT_READY: 409, PRECONDITION_REQUIRED: 428, PRECONDITION_FAILED: 412,
  COVERAGE_ASSESSMENT_STALE: 409, DEPENDENCY_UNAVAILABLE: 503, BODY_TOO_LARGE: 413, QUOTA: 429,
  // A missing, foreign or already-consumed proof is 403; a stale proof is 409.
  // Refusing to reveal someone else's history is ALWAYS 404 (D9): BINDING_REVOKED
  // and HISTORY_NOT_AVAILABLE are internal reasons that never reach the response.
  CHANNEL_PROOF_REQUIRED: 403, CHANNEL_PROOF_STALE: 409, CHANNEL_ORIGIN_REQUIRED: 403,
  IDENTITY_CONFLICT: 409, BINDING_REVOKED: 404, HISTORY_NOT_AVAILABLE: 404,
  // An expired link may be reissued by the same live F; a spent one never reopens;
  // confirming before CLAIM and without explicit consent are distinct refusals, and a
  // changed candidate version or pairing challenge is a conflict, not a retry.
  LINK_EXPIRED: 410, LINK_ALREADY_USED: 409, LINK_CLAIM_REQUIRED: 409,
  LINK_CONFIRMATION_REQUIRED: 428, LINK_CANDIDATE_CHANGED: 409,
  GROUP_CONFLICT: 409, ALREADY_IN_GROUP: 409, INVITATION_INVALID: 404,
  INVITATION_SUPERSEDED: 409, STALE_CLAIM: 409, ACCESS_LIMIT: 429,
  CALLBACK_ALREADY_OPEN: 409, INQUIRY_ALREADY_OPEN: 409,
  CALLBACK_PERMISSION_LOST: 409, RESERVE_UNAVAILABLE: 409,
};

export class RequestFailure extends HttpException {
  constructor(readonly code: RequestFailureCode) { super(code, STATUS[code]); this.name = 'RequestFailure'; }
}

export function deny(code: RequestFailureCode): never { throw new RequestFailure(code); }
