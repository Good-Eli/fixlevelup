/**
 * Route-family response policy registry (generic, release-safe).
 *
 * Some isolated `T` route families have a stricter response contract than the default
 * `ProblemFilter`: a closed problem vocabulary, `Cache-Control: no-store` on EVERY response, and
 * the same sanitized shape whether the failure came from a controller, a guard, or the body
 * parser. The body parser runs BEFORE the controller-scoped filter, so a malformed request body
 * would otherwise escape that policy and answer with the generic problem shape.
 *
 * This module is the seam that closes the gap WITHOUT teaching the release artifact about any
 * `T` subtree: it knows only an opaque handler interface, and the `T` composition registers its
 * own family at startup. In `R` the registry is simply empty, so the parser behaves exactly as
 * before.
 */

/** What a registered family can do to a response that failed before the controller ran. */
export interface RouteFamilyPolicy {
  /** The absolute path prefix this policy owns (matched on a segment boundary). */
  readonly prefix: string;
  /** Optional body byte limit override for this route family (defaults to P03 policy). */
  readonly bodyLimit?: number | undefined;
  /** Keep raw unparsed UTF-8 bytes in `req.body` / `req.rawBody` (for >53-bit int64 or HMAC verification). */
  readonly rawBody?: boolean | undefined;
  /**
   * Decorate EVERY response of the family, including parser failures.
   *
   * Called before the response is written, so `no-store` and any other family header is present
   * even when the parser is the component that failed.
   */
  decorate?(res: { setHeader(name: string, value: string): void }): void;
  /**
   * Write the family's sanitized problem for a pre-controller failure.
   *
   * It receives the HTTP status the parser proposed and must write the whole response itself.
   */
  problem(status: number, res: {
    setHeader(name: string, value: string): void; end(body?: string): void; statusCode: number;
  }): void;
}

const POLICIES: RouteFamilyPolicy[] = [];

/**
 * Registers one family policy.
 *
 * Idempotent by prefix: re-registering the same prefix replaces the previous policy, so a
 * process that composes the family twice does not answer with a stale handler.
 */
export function registerRouteFamilyPolicy(policy: RouteFamilyPolicy): void {
  const index = POLICIES.findIndex((candidate) => candidate.prefix === policy.prefix);
  if (index >= 0) { POLICIES[index] = policy; return; }
  POLICIES.push(policy);
}

/** Removes a policy (test teardown, and a clean shutdown of an operator process). */
export function unregisterRouteFamilyPolicy(prefix: string): void {
  const index = POLICIES.findIndex((candidate) => candidate.prefix === prefix);
  if (index >= 0) { POLICIES.splice(index, 1); }
}

/**
 * The policy that owns a request path, or `undefined` when the default behaviour applies.
 *
 * Matching is on a SEGMENT boundary, so a sibling path that merely shares the textual prefix
 * (for example a hypothetical `-other` variant) never matches a family policy.
 */
export function routeFamilyPolicyFor(path: string): RouteFamilyPolicy | undefined {
  const clean = path.split('?', 1)[0] ?? '';
  return POLICIES.find((candidate) => clean === candidate.prefix
    || clean.startsWith(`${candidate.prefix}/`));
}
