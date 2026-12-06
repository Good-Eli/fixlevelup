/**
 * P07-STORE · the CRM HTTP controller of the cloud witness
 * (docs/P07-STORE-CONTRACT.md §4.3, §4.4).
 *
 * `/api/v1/admin/cloud-witness/*`. Everything the contract fixes is here: the isolated
 * exception filter, `Cache-Control: no-store`, the exact-`Origin` check on the read, the
 * `Origin` + `X-CSRF-Token` mutation check, the strict `Idempotency-Key` / `If-Match` rules,
 * `ETag: "v<rowVersion>"` on the two routes that read or advance `row_version`, and the
 * standard `{ data, meta: { requestId } }` envelope.
 *
 * The controller never re-reads the request stream: the global `boundedJson` middleware has
 * already drained it into `req.body`, so a `GET` uses the full `assertNoGetBody` predicate and
 * `POST .../probe` expects exactly `{}`.
 */
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  Catch, Controller, Get, HttpException, Inject, Param, Post, Req, Res, UseFilters,
} from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { expectExactOrigin, header, requireMutation, sessionToken } from '../../auth/http.js';
import type { StaffRequest } from '../../auth/http.js';
import { WEB_AUTH_HTTP_CONFIG } from '../../auth/web-auth.controller.js';
import type { WebAuthHttpConfig } from '../../auth/web-auth.controller.js';
import { AUTHORIZATION_SERVICE } from '../../authz/authorization.resources.js';
import { AuthorizationError, CloudWitnessForbidden } from '../../authz/authorization.service.js';
import type { CloudWitnessAuthorizationApi, CloudWitnessContext } from '../../authz/authorization.service.js';
import type { CloudWitnessCapability } from '../../authz/capability.js';
import { CloudWitnessAdminService, etagOf, parseSwitchStateless } from './admin-service.js';
import type { ProbeOutcome, ProbePlan, RegisterOutcome, SettingsDto, SwitchOutcome, SwitchPendingResolution,
  SwitchResult } from './admin-service.js';
import { CloudWitnessFailure, CloudWitnessOperationError, CLOUD_WITNESS_STATUS, refuse } from './errors.js';
import type { CloudWitnessFailureCode } from './errors.js';
import type { CloudWitnessProfileCode } from './types.js';
import { CLOUD_WITNESS_KEY_PREFIX } from './config.js';

export const CLOUD_WITNESS_ADMIN_SERVICE = Symbol('CLOUD_WITNESS_ADMIN_SERVICE');
export const CLOUD_WITNESS_STATE_READER = Symbol('CLOUD_WITNESS_STATE_READER');

function envelope<T>(data: T): { data: T; meta: { requestId: string } } {
  return { data, meta: { requestId: randomUUID() } };
}

/**
 * `assertNoGetBody`: the global `boundedJson` middleware drains the stream before the
 * controller runs, so a `GET` with any body is a closed `400`.
 */
function assertNoGetBody(req: StaffRequest): void {
  const contentLength = header(req, 'content-length');
  const hasLength = contentLength !== undefined && contentLength !== '0';
  if (req.body !== undefined || hasLength || header(req, 'transfer-encoding') !== undefined) {
    refuse('CLOUD_WITNESS_INVALID');
  }
}

/** `queryParams(req, [])`: no query parameter is accepted on this surface. */
function noQuery(req: StaffRequest): void {
  const raw = req.url ?? '';
  const index = raw.indexOf('?');
  if (index >= 0 && raw.slice(index + 1).length > 0) { refuse('CLOUD_WITNESS_INVALID'); }
}

/**
 * `emptyBody(req.body)`: EXACTLY the empty JSON object.
 *
 * §4.3 and API §12.4 specify the probe request body as `{}`, so an absent body (`undefined`)
 * or an explicit `null` is NOT accepted — only a parsed plain object with no members. This is
 * stricter than tolerating "nothing", and it is the behaviour the DTO documents.
 */
function emptyBody(body: unknown): void {
  if (typeof body !== 'object' || body === null || Array.isArray(body)
    || Object.getPrototypeOf(body) !== Object.prototype || Object.keys(body).length > 0) {
    refuse('CLOUD_WITNESS_INVALID');
  }
}

function sendJson(res: ServerResponse, status: number, data: unknown, etag?: string): void {
  res.setHeader('Cache-Control', 'no-store');
  if (etag !== undefined) { res.setHeader('ETag', etag); }
  const payload = JSON.stringify(envelope(data));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload, 'utf8'));
  res.end(payload);
}

/**
 * The isolated problem filter.
 *
 * It is aligned with `ChannelAdminProblemFilter` and is registered on the controller, so it
 * sees an exception BEFORE the global `ProblemFilter`. The order matters: the cloud witness
 * codes and `CloudWitnessForbidden`/`AuthorizationError` are decided first, then a generic
 * `HttpException`, and anything unknown becomes a sanitized `500 INTERNAL_ERROR` — a raw
 * PostgreSQL driver message or an S3 SDK message never reaches the wire.
 */
@Catch()
export class CloudWitnessExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    if (response.headersSent || response.destroyed) { return; }
    response.setHeader('Cache-Control', 'no-store');
    let status = 500;
    let code = 'INTERNAL_ERROR';
    if (exception instanceof CloudWitnessFailure) {
      status = exception.getStatus();
      code = exception.code;
    } else if (exception instanceof CloudWitnessForbidden) {
      status = 403;
      code = 'CLOUD_WITNESS_FORBIDDEN';
    } else if (exception instanceof AuthorizationError) {
      if (exception.code === 'UNAUTHORIZED') {
        status = 401;
        code = 'UNAUTHORIZED';
      } else if (exception.code === 'FORBIDDEN') {
        status = 403;
        code = 'CLOUD_WITNESS_FORBIDDEN';
      }
    } else if (exception instanceof CloudWitnessOperationError) {
      // §2.1/§4.4: a witness-layer failure that escaped a domain adapter is still a closed
      // `503 CLOUD_WITNESS_UNAVAILABLE`. An integrity violation is logged technically and
      // reported to the caller with the SAME closed status, never as a raw 500.
      status = CLOUD_WITNESS_STATUS.CLOUD_WITNESS_UNAVAILABLE;
      code = 'CLOUD_WITNESS_UNAVAILABLE';
    } else if (exception instanceof HttpException) {
      const proposed = exception.getStatus();
      status = proposed >= 400 && proposed <= 599 ? proposed : 500;
      code = status === 401 ? 'UNAUTHORIZED'
        : status === 403 ? 'CLOUD_WITNESS_FORBIDDEN'
          : status === 404 ? 'CLOUD_WITNESS_NOT_FOUND'
            : status === 400 ? 'CLOUD_WITNESS_INVALID'
              : status === 428 ? 'PRECONDITION_REQUIRED'
                : status === 412 ? 'CLOUD_WITNESS_VERSION_CONFLICT'
                  : 'REQUEST_REJECTED';
    }
    writeCloudWitnessProblem(status, code, response);
  }
}

/**
 * The ONE sanitized problem writer of the family (§4.4).
 *
 * The controller filter and the body-parser family policy both use it, so a failure before the
 * controller and a failure inside it answer with the SAME shape — and neither can leak an S3
 * message, a PostgreSQL error or a bucket name.
 */
export function writeCloudWitnessProblem(status: number, code: string,
  response: { setHeader(name: string, value: string): void; end(body?: string): void; statusCode: number }): void {
  response.statusCode = status;
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
  response.end(JSON.stringify({ type: 'about:blank', title: code, status, code, requestId: randomUUID() }));
}

/** The route prefix of the four CRM routes (`api/v1/admin/cloud-witness`). */
export const CLOUD_WITNESS_ROUTE_PREFIX = '/api/v1/admin/cloud-witness';

/**
 * The parser-boundary policy of the family.
 *
 * `boundedJson` consults it BEFORE the controller filter can run, so a malformed, oversized or
 * mistyped request body still answers with the closed problem vocabulary and `no-store`.
 */
export const CLOUD_WITNESS_ROUTE_POLICY = Object.freeze({
  prefix: CLOUD_WITNESS_ROUTE_PREFIX,
  decorate: (res: { setHeader(name: string, value: string): void }): void => {
    res.setHeader('Cache-Control', 'no-store');
  },
  problem: (status: number, res: { setHeader(name: string, value: string): void;
    end(body?: string): void; statusCode: number }): void => {
    const code = status === 413 ? 'CLOUD_WITNESS_INVALID'
      : status === 415 ? 'CLOUD_WITNESS_INVALID'
        : status === 408 ? 'REQUEST_TIMEOUT'
          : 'CLOUD_WITNESS_INVALID';
    writeCloudWitnessProblem(status >= 400 && status <= 599 ? status : 400, code, res);
  },
});

/**
 * What the controller needs from the composition beyond the service itself.
 *
 * There is deliberately NO write-transaction seam here. Every mutation of `Register`, `Probe`
 * and `Switch` runs on the client its own `withCloudWitness(..., 'write')` transaction hands
 * the service, so the last-statement `assertProofCurrent` can still roll it back (§4.3). A
 * `withWriteClient` callback would reopen exactly the hole this contract closes: a COMMIT that
 * happens before the live-session re-check.
 */
export interface CloudWitnessControllerDeps {
  /** `generation -> (profileRevisionId, configurationDigest)` from `043`, or `undefined`. */
  readonly generationInDb: (generation: number) => Promise<{ profileRevisionId: string; configurationDigest: string } | undefined>;
  /** Whether every contour prefix of one generation is empty in its bucket. */
  readonly contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) => Promise<boolean>;
}

@Controller('api/v1/admin/cloud-witness')
@UseFilters(CloudWitnessExceptionFilter)
export class CloudWitnessController {
  constructor(
    @Inject(AUTHORIZATION_SERVICE) private readonly authz: CloudWitnessAuthorizationApi,
    @Inject(WEB_AUTH_HTTP_CONFIG) private readonly webConfig: WebAuthHttpConfig,
    @Inject(CLOUD_WITNESS_ADMIN_SERVICE) private readonly service: CloudWitnessAdminService,
    @Inject(CLOUD_WITNESS_STATE_READER) private readonly deps: CloudWitnessControllerDeps,
  ) {}

  private runRead<T>(req: StaffRequest, capability: CloudWitnessCapability,
    fn: (ctx: CloudWitnessContext) => Promise<T>): Promise<T> {
    noQuery(req);
    assertNoGetBody(req);
    // `expectExactOrigin` rejects a MISMATCHED Origin; an ABSENT one is allowed, which is what
    // a same-origin browser `fetch` in `mode: 'same-origin'` actually sends on a GET. The
    // protection against a cross-site read is the session cookie plus `no-store`, not the
    // presence of the header.
    expectExactOrigin(req, this.webConfig.origin);
    const token = sessionToken(req);
    return this.authz.withCloudWitness({ kind: 'staff-web', token }, [capability], fn);
  }

  private runMutation<T>(req: StaffRequest, capability: CloudWitnessCapability,
    fn: (ctx: CloudWitnessContext) => Promise<T>): Promise<T> {
    noQuery(req);
    const token = sessionToken(req);
    requireMutation(req, token, this.webConfig);
    return this.authz.withCloudWitness({ kind: 'staff-web', token }, [capability], fn, 'write');
  }

  /** `GET /settings` — `cloud.witness.read`, exact `Origin`, `ETag`. */
  @Get('settings')
  async settings(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const dto: SettingsDto = await this.runRead(req, 'cloud.witness.read', (ctx) => this.service.settings(ctx.client));
    sendJson(res, 200, dto, etagOf(dto.rowVersion));
  }

  /** `POST /profiles` — `cloud.witness.manage`, `Idempotency-Key`, NO `If-Match`. */
  @Post('profiles')
  async register(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const outcome: RegisterOutcome = await this.runMutation(req, 'cloud.witness.manage', (ctx) =>
      this.service.register(ctx, {
        idempotencyKey: header(req, 'idempotency-key') ?? '',
        ifMatch: header(req, 'if-match'),
        body: parseRegisterBody(req.body),
      }));
    sendJson(res, outcome.replayed ? 200 : 201, outcome);
  }

  /**
   * `POST /profiles/:id/probe` — `cloud.witness.manage`, `Idempotency-Key`, body `{}`.
   *
   * Three SEPARATE authorization callbacks, exactly as §4.3 step 3 prescribes:
   *
   *  A. a short read transaction (validated revision + idempotency replay) that COMMITS;
   *  B. the S3 round trip, with NO database transaction open;
   *  C. a short WRITE transaction that commits the PASS or FAIL on ITS OWN authorized client.
   *
   * Holding A open across B would pin a pooled connection for the whole probe and let a
   * saturated pool deadlock A against C's connection request.
   *
   * C MUST run on the client `withCloudWitness(..., 'write')` hands it: `assertProofCurrent`
   * re-verifies the live session as the last statement before COMMIT, so a session that
   * expired during the out-of-transaction S3 work rolls the probe and its receipt back instead
   * of answering `401` over an already-committed effect (§4.3: a `4xx` is never journaled).
   *
   * ORDERING (§4.3, Probe phase A): the authentication/authorization barrier — session, CSRF
   * and `Origin` via `requireMutation` — runs BEFORE the body/header validation. A caller with
   * no session must see `401` and a caller with a bad CSRF/`Origin` `403`, not a `400` about a
   * body it was never authorized to send.
   */
  @Post('profiles/:id/probe')
  async probe(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') id: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    noQuery(req);
    // Phase A, part 1: the authorization barrier (session -> 401, Origin/CSRF -> 403).
    const token = sessionToken(req);
    requireMutation(req, token, this.webConfig);
    // Phase A, part 2: the stateless body/header validation of the authorized caller.
    emptyBody(req.body);
    const envelope = {
      idempotencyKey: header(req, 'idempotency-key') ?? '',
      ifMatch: header(req, 'if-match'),
      body: {} as Record<string, never>,
    };
    // Phase A ends here: `withCloudWitness` has committed its transaction before it returns.
    const plan: ProbePlan = await this.authz.withCloudWitness({ kind: 'staff-web', token },
      ['cloud.witness.manage'], (ctx) => this.service.probeBegin(ctx, id, envelope));
    if (plan.kind === 'replay') {
      sendJson(res, 200, plan.outcome);
      return;
    }
    // Phase B: outside every database transaction.
    const result = await this.service.probeBucket(plan);
    // Phase C: a fresh, WRITE authorization transaction; the probe and its receipt are written
    // on ITS client, so the final live-session check can still roll them back.
    const outcome: ProbeOutcome = await this.authz.withCloudWitness({ kind: 'staff-web', token },
      ['cloud.witness.manage'], (ctx) => this.service.probeCommit(ctx, plan, result), 'write');
    // A FAIL probe is a committed, idempotent result: it is never an exception.
    sendJson(res, 200, outcome);
  }

  /**
   * `POST /switch` — `cloud.witness.manage`, `Idempotency-Key`, mandatory `If-Match`.
   *
   * Lock order (§4.3 steps 1–4), which is what makes this deadlock-free:
   *  1. stateless validation of the body and the two headers — the header/body rules that do not
   *     need a database, so a malformed request is refused before any connection is taken;
   *  2. the OFF-DB manifest lock, acquired BEFORE any database transaction, wrapping step 2's
   *     PENDING reconciliation (which does S3 listing/repair/writes and therefore MUST NOT run
   *     inside an authorization transaction — no pooled connection and no RBAC lock is held
   *     across it, §4.3 p.238), the single authorized transaction and the post-commit ACTIVE;
   *  3. exactly ONE `withCloudWitness(..., 'write')` transaction that writes PENDING, the
   *     generation, the state singleton and the receipt, with `SET LOCAL synchronous_commit =
   *     on` — and whose final `assertProofCurrent` still rolls it back if the session expired
   *     during the S3 work;
   *  4. the superseding ACTIVE manifest, written after the commit under the SAME lock. Its
   *     failure is resolved as §4.3 p.253 prescribes, never reported as a silent success.
   */
  @Post('switch')
  async switch(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    noQuery(req);
    const token = sessionToken(req);
    requireMutation(req, token, this.webConfig);
    const envelope = {
      idempotencyKey: header(req, 'idempotency-key') ?? '',
      ifMatch: header(req, 'if-match'),
      body: parseSwitchBody(req.body),
    };
    // §4.3 step 1: `If-Match` (428 absent / 400 malformed), the strict `Idempotency-Key` (400) and
    // the DTO are STATELESS and are decided BEFORE the manifest lock and before any database
    // transaction. `parseSwitchBody` above already refused an invalid body.
    const stateless = parseSwitchStateless(envelope);
    const deps: SwitchPendingResolution = {
      generationInDb: (generation: number) => this.deps.generationInDb(generation),
      contourPrefixesEmpty: (generation: number, profileCode: CloudWitnessProfileCode) =>
        this.deps.contourPrefixesEmpty(generation, profileCode),
    };
    const outcome: SwitchOutcome = await this.service.manifestLock(async () => {
      // §4.3 step 2, strictly OUTSIDE `withCloudWitness`: the append-only reconciliation of an
      // interrupted slot (plus the repair of a partially mirrored phase) is pure S3 work, so no
      // pooled connection and no RBAC lock is held across it (§4.3 p.238).
      await this.service.reconcilePending(deps.generationInDb, deps.contourPrefixesEmpty);
      let result: SwitchResult;
      try {
        result = await this.authz.withCloudWitness({ kind: 'staff-web', token },
          ['cloud.witness.manage'], (ctx) => this.service.switch(ctx, envelope,
            deps.generationInDb, deps.contourPrefixesEmpty, { stateless, reconcile: false }), 'write');
      } catch (error) {
        // §4.3 p.253: a failure around the commit may still have left a PENDING behind (an
        // ambiguous COMMIT, a SQL error after the PENDING write, a session that expired before
        // the receipt committed). Resolve the slot — G+1 committed -> ACTIVE, absent with empty
        // contours -> ABORTED, absent but with contour objects -> leave the PENDING — and keep
        // the original refusal: a retry with the SAME Idempotency-Key then replays the stored
        // outcome, so a committed switch is never lost and a lost one is never reported as 200.
        await this.service.resolveFailedSwitch(deps.generationInDb, deps.contourPrefixesEmpty);
        throw error;
      }
      // §4.3 step 4: the commit is durable; the ACTIVE mirror is promoted from the PENDING
      // payload the transaction wrote, so its bytes are reproducible.
      return this.service.finishSwitch(result, deps);
    });
    sendJson(res, 200, outcome, etagOf(outcome.rowVersion));
  }
}

/** Strict registration DTO: every field required, no unknown member, endpoint/region literal. */
export function parseRegisterBody(body: unknown): {
  profileCode: CloudWitnessProfileCode; endpoint: string; region: string; bucket: string;
  keyPrefix: string; secretRef: string; configurationDigest: string; reason: string;
} {
  const record = strictRecord(body, ['profileCode', 'endpoint', 'region', 'bucket', 'keyPrefix', 'secretRef',
    'configurationDigest', 'reason']);
  const profileCode = record['profileCode'];
  if (profileCode !== 'YANDEX_CLOUD' && profileCode !== 'YANDEX_OBJECT_STORAGE') { return refuse('CLOUD_WITNESS_INVALID'); }
  if (record['endpoint'] !== 'https://storage.yandexcloud.net') { return refuse('CLOUD_WITNESS_INVALID'); }
  if (record['region'] !== 'ru-central1') { return refuse('CLOUD_WITNESS_INVALID'); }
  return Object.freeze({
    profileCode,
    endpoint: 'https://storage.yandexcloud.net',
    region: 'ru-central1',
    bucket: match(record, 'bucket', /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 63),
    keyPrefix: match(record, 'keyPrefix', CLOUD_WITNESS_KEY_PREFIX, 128),
    secretRef: match(record, 'secretRef', /^[a-z0-9][a-z0-9._:/-]{2,159}$/, 160),
    configurationDigest: match(record, 'configurationDigest', /^[0-9a-f]{64}$/, 64),
    reason: reason(record['reason']),
  });
}

/** Strict switch DTO. */
export function parseSwitchBody(body: unknown): { targetProfileRevisionId: string; reason: string } {
  const record = strictRecord(body, ['targetProfileRevisionId', 'reason']);
  const target = record['targetProfileRevisionId'];
  if (typeof target !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(target)) {
    return refuse('CLOUD_WITNESS_INVALID');
  }
  return Object.freeze({ targetProfileRevisionId: target.toLowerCase(), reason: reason(record['reason']) });
}

function strictRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) { return refuse('CLOUD_WITNESS_INVALID'); }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) { return refuse('CLOUD_WITNESS_INVALID'); }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length) { return refuse('CLOUD_WITNESS_INVALID'); }
  for (const key of keys) { if (!Object.hasOwn(record, key)) { return refuse('CLOUD_WITNESS_INVALID'); } }
  return record;
}

function match(record: Record<string, unknown>, key: string, expression: RegExp, maxLength: number): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || !expression.test(value)) {
    return refuse('CLOUD_WITNESS_INVALID');
  }
  return value;
}

/** `reason`: 1..500 characters, never whitespace-only, control-char, or lone-surrogate. */
function hasDisallowedReasonChar(value: string): boolean {
  for (const ch of value) {
    if (ch === '\t' || ch === '\n' || ch === '\r') { continue; }
    if (/[\p{Cc}\p{Cs}]/u.test(ch)) { return true; }
  }
  return false;
}
function reason(value: unknown): string {
  if (typeof value !== 'string' || hasDisallowedReasonChar(value) || !/\P{White_Space}/u.test(value)) {
    return refuse('CLOUD_WITNESS_INVALID');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || Array.from(value).length > 500) { return refuse('CLOUD_WITNESS_INVALID'); }
  return value;
}

/** Re-exported so the composition can type its provider without importing `errors.ts`. */
export type { CloudWitnessFailureCode };
