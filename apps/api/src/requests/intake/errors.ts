/**
 * P07-ADAPTER-CORE §1.4 · the request-domain refusal vocabulary.
 *
 * The implementation moved to the R-safe `common/request-failure.ts` so that
 * `src/channels/admin` can reuse the exact same `RequestFailure` class without importing the
 * release-prohibited `src/requests` subtree (`AC-P0-1`, `CS-3`). This module stays the
 * canonical import point of the request domain and re-exports it unchanged: constructor,
 * `code`, HTTP status, `name` and `instanceof RequestFailure` are preserved.
 */
export { RequestFailure, deny } from '../../common/request-failure.js';
export type { RequestFailureCode } from '../../common/request-failure.js';
