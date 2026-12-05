/**
 * P07-STORE · the closed refusal vocabulary of the off-site cloud witness
 * (docs/P07-STORE-CONTRACT.md §4.4).
 *
 * This dictionary is deliberately isolated: it never mixes with `RequestFailureCode`,
 * never changes `P05_PROBLEM_STATUS`, and never carries a raw S3 SDK message, a bucket
 * name, an endpoint, a credential or a PostgreSQL driver text. The class extends
 * `HttpException` so `AuthorizationService.transaction()` rolls the transaction back and
 * lets the refusal through unchanged.
 */
import { HttpException } from '@nestjs/common';

/** Every refusal the cloud witness administrative contour can produce. */
export type CloudWitnessFailureCode =
  | 'CLOUD_WITNESS_INVALID' | 'CLOUD_WITNESS_FORBIDDEN' | 'CLOUD_WITNESS_NOT_FOUND'
  | 'CLOUD_WITNESS_PROBE_REQUIRED' | 'CLOUD_WITNESS_PROBE_EXPIRED'
  | 'CLOUD_WITNESS_IDEMPOTENCY_CONFLICT' | 'CLOUD_WITNESS_PROFILE_CONFLICT'
  | 'CLOUD_WITNESS_VERSION_CONFLICT' | 'PRECONDITION_REQUIRED' | 'CLOUD_WITNESS_UNAVAILABLE';

export const CLOUD_WITNESS_STATUS: Readonly<Record<CloudWitnessFailureCode, number>> = Object.freeze({
  CLOUD_WITNESS_INVALID: 400,
  CLOUD_WITNESS_FORBIDDEN: 403,
  CLOUD_WITNESS_NOT_FOUND: 404,
  CLOUD_WITNESS_PROBE_REQUIRED: 409,
  CLOUD_WITNESS_PROBE_EXPIRED: 409,
  CLOUD_WITNESS_IDEMPOTENCY_CONFLICT: 409,
  CLOUD_WITNESS_PROFILE_CONFLICT: 409,
  CLOUD_WITNESS_VERSION_CONFLICT: 412,
  PRECONDITION_REQUIRED: 428,
  CLOUD_WITNESS_UNAVAILABLE: 503,
});

/**
 * The internal failure of the witness store and the dual-write adapters (§2.1).
 *
 * It is NOT an `HttpException`: the adapters translate it into their own closed
 * vocabulary (`DEPENDENCY_UNAVAILABLE` for the revocation journal and client file
 * ledger, `FileLedgerError('LEDGER_UNAVAILABLE')` for the file ledger and the floor
 * store). `code` is one of two values and `message` is exactly the code, so no S3 SDK
 * text, URL or credential can reach a caller, a log or an HTTP response.
 */
export const CLOUD_WITNESS_OPERATION_FAILURES = [
  'DEPENDENCY_UNAVAILABLE',
  'CLOUD_WITNESS_INTEGRITY_VIOLATION',
] as const;
export type CloudWitnessOperationFailure = (typeof CLOUD_WITNESS_OPERATION_FAILURES)[number];

export class CloudWitnessOperationError extends Error {
  constructor(readonly code: CloudWitnessOperationFailure) {
    super(code);
    this.name = 'CloudWitnessOperationError';
  }
}

/** Closed constructor: the message is always exactly the code. */
export function witnessFailure(code: CloudWitnessOperationFailure): never {
  throw new CloudWitnessOperationError(code);
}

export function isCloudWitnessOperationError(value: unknown): value is CloudWitnessOperationError {
  return value instanceof CloudWitnessOperationError;
}

/** The administrative refusal (§4.4). */
export class CloudWitnessFailure extends HttpException {
  constructor(readonly code: CloudWitnessFailureCode) {
    super(code, CLOUD_WITNESS_STATUS[code]);
    this.name = 'CloudWitnessFailure';
  }
}

export function refuse(code: CloudWitnessFailureCode): never {
  throw new CloudWitnessFailure(code);
}

export function isCloudWitnessFailureCode(value: unknown): value is CloudWitnessFailureCode {
  return typeof value === 'string' && Object.hasOwn(CLOUD_WITNESS_STATUS, value);
}
