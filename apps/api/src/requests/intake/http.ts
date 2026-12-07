import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { All, Catch, Controller, HttpException, Inject, Req, Res } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { matchP05Route, P05_BODY_BYTES, P05_PROBLEM_STATUS, parseP05Etag } from '@fixlevelup/p03-contracts/p05';
import type { P05Operation, P05ProblemCode } from '@fixlevelup/p03-contracts/p05';
import type { MessageVisibility } from '@fixlevelup/p03-contracts/p07';
import type { ContactTaskOutcome, ContactTaskState } from '../../contact-tasks/tasks.js';
import type { StaffRequest } from '../../auth/http.js';
import { expectExactOrigin, header, requireMutation, sessionToken, staffSessionCsrf } from '../../auth/http.js';
import type { WebAuthHttpConfig } from '../../auth/web-auth.controller.js';
import { AuthorizationError } from '../../authz/authorization.service.js';
import { F_MAX_COOKIE_BYTES, FormSessionError } from '../../form-session/contract.js';
import { formatHostCookie } from '../../form-session/cookies.js';
import { FormSessionAuthError } from '../../form-session/service.js';
import { boundedJsonForFormSession } from '../../form-session/body-parser.js';
import { P05_F_BODY_LIMIT_BYTES } from '../../form-session/routes.js';
import { registerRouteFamilyPolicy } from '../../runtime/route-family.js';
import { closeAfterProblem, readBoundedJson } from '../../settings/management/body-parser.js';
import { parseRegistryQuery } from '../registry/filters.js';
import type { CrmContractVersion } from '../registry/store.js';
import { COMMENT_BODY_BYTES } from '../card/comments.js';
import { SEARCH_BODY_BYTES } from '../search/contract.js';
import { parseDashboardLink } from '../dashboard/contract.js';
import { deny, RequestFailure } from './errors.js';
import { PRELIMINARY_QUEUE_LIMIT } from './preliminary.js';
import type { CreatePreliminaryInput } from './preliminary.js';
import type { FProof, RequestIntake, StaffCommand, WriteInput, WriteResult } from './service.js';

interface Readiness {
  requestEffectsReady(): Promise<boolean>;
  requestIntakeReady(): Promise<boolean>;
  formSessionReady(): Promise<boolean>;
}
interface HttpDependencies {
  readonly service: RequestIntake;
  readonly readiness: Readiness;
  readonly origin: string;
  readonly staff: WebAuthHttpConfig;
}
export const REQUEST_INTAKE_HTTP = Symbol('REQUEST_INTAKE_HTTP');
const RAW_HEADERS = ['cookie','origin','authorization','content-type','content-encoding','content-length',
  'transfer-encoding','x-form-session-id','x-auth-request','x-csrf-token','x-crm-contract-version',
  'idempotency-key','if-match','if-none-match'];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function registryQueryString(method: string, target: string): string | null {
  if (method !== 'GET') { return null; }
  const separator = target.indexOf('?');
  const path = separator === -1 ? target : target.slice(0, separator);
  if (path !== '/api/v1/requests') { return null; }
  return separator === -1 ? '' : target.slice(separator + 1);
}

function crmDetail(method: string, target: string) {
  if (method !== 'GET' && method !== 'POST') { return null; }
  const detail = /^(.+)\/(card|events|comments|contact-details)$/.exec(target);
  const route = detail?.[1] === undefined ? null : matchP05Route('GET',detail[1]);
  if (route?.operation !== 'readStaffRequest' || detail?.[0] !== target) { return null; }
  const resource = detail[2];
  if (resource !== 'comments' && method !== 'GET') { return null; }
  return { id:route.params.id, resource };
}

function isRegistrySearch(method: string, target: string): boolean {
  return method === 'POST' && target === '/api/v1/requests/search';
}

function isDashboard(method: string, target: string): boolean {
  return method === 'GET' && target === '/api/v1/crm/dashboard';
}

type PublicPreliminaryRoute =
  | { readonly kind: 'create' }
  | { readonly kind: 'status'; readonly preliminaryId: string };

function publicPreliminaryRoute(method: string, target: string): PublicPreliminaryRoute | null {
  if (method === 'POST' && target === '/api/v1/public/preliminary-intakes') {
    return { kind: 'create' };
  }
  if (method === 'GET') {
    const match = /^\/api\/v1\/public\/preliminary-intakes\/([^/?#]+)\/status$/.exec(target);
    if (match?.[1]) { return { kind: 'status', preliminaryId: match[1] }; }
  }
  return null;
}

export function registerPublicPreliminaryRouteFamilyPolicy(): void {
  registerRouteFamilyPolicy({
    prefix: '/api/v1/public/preliminary-intakes',
    bodyLimit: P05_F_BODY_LIMIT_BYTES,
    rawBody: true,
    decorate: (res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
    },
    problem: (proposedStatus, res) => {
      const mapped = CLOSED_CODES[proposedStatus];
      const status = mapped === undefined ? 500 : proposedStatus;
      const code = mapped ?? 'INTERNAL_ERROR';
      res.statusCode = status;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Type', 'application/problem+json');
      res.end(JSON.stringify({ type: 'about:blank', title: code, status, code, requestId: randomUUID() }));
    },
  });
}

registerPublicPreliminaryRouteFamilyPolicy();

type CrmPreliminaryRoute =
  | { readonly kind: 'list'; readonly query: string }
  | { readonly kind: 'matches' }
  | { readonly kind: 'redeem'; readonly preliminaryId: string }
  | { readonly kind: 'cancel'; readonly preliminaryId: string }
  | { readonly kind: 'phoneIntake' }
  | { readonly kind: 'confirmCallback'; readonly requestId: string }
  | { readonly kind: 'issuePhoneLink'; readonly requestId: string }
  | { readonly kind: 'cancelPhoneLink'; readonly requestId: string; readonly invitationId: string };

function crmPreliminaryRoute(method: string, target: string): CrmPreliminaryRoute | null {
  if (method === 'GET') {
    const separator = target.indexOf('?');
    const path = separator === -1 ? target : target.slice(0, separator);
    if (path === '/api/v1/crm/preliminary-intakes') {
      return { kind: 'list', query: separator === -1 ? '' : target.slice(separator + 1) };
    }
    return null;
  }
  if (method !== 'POST') { return null; }
  if (target === '/api/v1/crm/preliminary-intakes/matches') { return { kind: 'matches' }; }
  if (target === '/api/v1/crm/phone-intakes') { return { kind: 'phoneIntake' }; }
  const redeem = /^\/api\/v1\/crm\/preliminary-intakes\/([^/?#]+)\/redeem$/.exec(target);
  if (redeem?.[1]) { return { kind: 'redeem', preliminaryId: redeem[1] }; }
  const cancel = /^\/api\/v1\/crm\/preliminary-intakes\/([^/?#]+)\/cancel$/.exec(target);
  if (cancel?.[1]) { return { kind: 'cancel', preliminaryId: cancel[1] }; }
  const confirm = /^\/api\/v1\/requests\/([^/?#]+)\/phone-callbacks\/confirm$/.exec(target);
  if (confirm?.[1]) { return { kind: 'confirmCallback', requestId: confirm[1] }; }
  const issue = /^\/api\/v1\/requests\/([^/?#]+)\/phone-links$/.exec(target);
  if (issue?.[1]) { return { kind: 'issuePhoneLink', requestId: issue[1] }; }
  const cancelLink = /^\/api\/v1\/requests\/([^/?#]+)\/phone-links\/([^/?#]+)\/cancel$/.exec(target);
  if (cancelLink?.[1] && cancelLink[2]) {
    return { kind: 'cancelPhoneLink', requestId: cancelLink[1], invitationId: cancelLink[2] };
  }
  return null;
}

type CrmContactTaskRoute =
  | { readonly kind: 'listTasks'; readonly query: string }
  | { readonly kind: 'readTask'; readonly taskId: string }
  | { readonly kind: 'takeTask'; readonly taskId: string }
  | { readonly kind: 'returnTask'; readonly taskId: string }
  | { readonly kind: 'closeTask'; readonly taskId: string }
  | { readonly kind: 'revealPhone'; readonly taskId: string }
  | { readonly kind: 'replyTask'; readonly taskId: string }
  | { readonly kind: 'listMessages'; readonly requestId: string }
  | { readonly kind: 'sendMessage'; readonly requestId: string }
  | { readonly kind: 'listUndelivered'; readonly requestId: string };

function crmContactTaskRoute(method: string, target: string): CrmContactTaskRoute | null {
  if (method === 'GET') {
    const separator = target.indexOf('?');
    const path = separator === -1 ? target : target.slice(0, separator);
    if (path === '/api/v1/crm/contact-tasks') {
      return { kind: 'listTasks', query: separator === -1 ? '' : target.slice(separator + 1) };
    }
    const readTask = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)$/.exec(target);
    if (readTask?.[1]) { return { kind: 'readTask', taskId: readTask[1] }; }
    const messages = /^\/api\/v1\/requests\/([^/?#]+)\/messages$/.exec(target);
    if (messages?.[1]) { return { kind: 'listMessages', requestId: messages[1] }; }
    const undelivered = /^\/api\/v1\/requests\/([^/?#]+)\/undelivered-notifications$/.exec(target);
    if (undelivered?.[1]) { return { kind: 'listUndelivered', requestId: undelivered[1] }; }
    return null;
  }
  if (method !== 'POST') { return null; }
  const take = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)\/take$/.exec(target);
  if (take?.[1]) { return { kind: 'takeTask', taskId: take[1] }; }
  const ret = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)\/return$/.exec(target);
  if (ret?.[1]) { return { kind: 'returnTask', taskId: ret[1] }; }
  const close = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)\/close$/.exec(target);
  if (close?.[1]) { return { kind: 'closeTask', taskId: close[1] }; }
  const reveal = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)\/reveal-phone$/.exec(target);
  if (reveal?.[1]) { return { kind: 'revealPhone', taskId: reveal[1] }; }
  const reply = /^\/api\/v1\/crm\/contact-tasks\/([^/?#]+)\/replies$/.exec(target);
  if (reply?.[1]) { return { kind: 'replyTask', taskId: reply[1] }; }
  const send = /^\/api\/v1\/requests\/([^/?#]+)\/messages$/.exec(target);
  if (send?.[1]) { return { kind: 'sendMessage', requestId: send[1] }; }
  return null;
}

const CONTACT_TASK_STATES = new Set<string>(['OPEN', 'ASSIGNED', 'CLOSED', 'CANCELLED']);

function parseContactTasksQuery(queryString: string): { readonly cityId: string; readonly state?: ContactTaskState } {
  if (queryString.length > 2048 || queryString.includes('#')) { return deny('INVALID_REQUEST'); }
  const query = new URLSearchParams(queryString);
  const seen = new Set<string>();
  for (const [key] of query) {
    if ((key !== 'cityId' && key !== 'state') || seen.has(key)) {
      return deny('INVALID_REQUEST');
    }
    seen.add(key);
  }
  const cityId = query.get('cityId');
  if (cityId === null || !UUID.test(cityId)) { return deny('INVALID_REQUEST'); }
  const state = query.get('state');
  if (state === null) { return { cityId }; }
  if (!CONTACT_TASK_STATES.has(state)) { return deny('INVALID_REQUEST'); }
  return { cityId, state: state as ContactTaskState };
}

function crmContractVersion(req: StaffRequest): CrmContractVersion {
  const value = header(req, 'x-crm-contract-version');
  if (value === undefined || value === 'p06-v1') { return 'p06-v1'; }
  if (value === 'p07-v1') { return 'p07-v1'; }
  return deny('INVALID_REQUEST');
}

function parseJsonObject(req: StaffRequest): Record<string, unknown> {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) { return deny('INVALID_REQUEST'); }
  try {
    const parsed: unknown = JSON.parse(req.body.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return deny('INVALID_REQUEST');
    }
    return parsed as Record<string, unknown>;
  } catch {
    return deny('INVALID_REQUEST');
  }
}

function tryParseJsonObject(req: StaffRequest): Record<string, unknown> | null {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) { return null; }
  try {
    const parsed: unknown = JSON.parse(req.body.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function hasAllowedKeys(
  body: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.hasOwn(body, key)) { return false; }
  }
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) { return false; }
  }
  return true;
}

function assertAllowedKeys(
  body: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (!hasAllowedKeys(body, required, optional)) {
    return deny('INVALID_REQUEST');
  }
}

function parseVersionIfMatch(value: string | undefined): number {
  if (value === undefined) { return deny('PRECONDITION_REQUIRED'); }
  const match = /^"v([1-9]\d*)"$/.exec(value);
  if (!match?.[1]) { return deny('PRECONDITION_REQUIRED'); }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) { return deny('PRECONDITION_REQUIRED'); }
  return parsed;
}

function parseOptionalVersionIfMatch(
  value: string | undefined,
): { readonly expectedVersion: number; readonly preconditionRequired: boolean } {
  if (value === undefined) { return { expectedVersion: 0, preconditionRequired: true }; }
  const match = /^"v([1-9]\d*)"$/.exec(value);
  if (!match?.[1]) { return { expectedVersion: 0, preconditionRequired: true }; }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed) || parsed < 1) { return { expectedVersion: 0, preconditionRequired: true }; }
  return { expectedVersion: parsed, preconditionRequired: false };
}

function requireP05IfMatch(value: string | undefined): string {
  if (value === undefined || parseP05Etag(value) === null) { return deny('PRECONDITION_REQUIRED'); }
  return value;
}

function parsePreliminaryQuery(queryString: string): { readonly cityId: string; readonly limit: number; readonly cursor?: string } {
  if (queryString.length > 2048 || queryString.includes('#')) { return deny('INVALID_REQUEST'); }
  const query = new URLSearchParams(queryString);
  const seen = new Set<string>();
  for (const [key] of query) {
    if ((key !== 'cityId' && key !== 'limit' && key !== 'cursor') || seen.has(key)) {
      return deny('INVALID_REQUEST');
    }
    seen.add(key);
  }
  const cityId = query.get('cityId');
  if (cityId === null || !UUID.test(cityId)) { return deny('INVALID_REQUEST'); }
  const rawLimit = query.get('limit') ?? '30';
  if (!/^[1-9]\d*$/.test(rawLimit)) { return deny('INVALID_REQUEST'); }
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PRELIMINARY_QUEUE_LIMIT) {
    return deny('INVALID_REQUEST');
  }
  const cursor = query.get('cursor');
  return cursor === null ? { cityId, limit } : { cityId, limit, cursor };
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Request-Id', randomUUID());
  res.statusCode = statusCode;
  res.end(JSON.stringify({ data }));
}

/** Install only in T. Unknown aliases don't get interpreted or forwarded as a
 * successful route; real P03/P04 and S2 paths keep their own parser. */
export function intakeBody(readiness: Readiness) {
  const form = boundedJsonForFormSession(readiness);
  return (req: StaffRequest,res: ServerResponse,next: (error?: HttpException) => void): void => {
    const method = req.method ?? '';
    const target = req.url ?? '';
    const detail = crmDetail(method,target);
    const search = isRegistrySearch(method,target);
    const preliminary = crmPreliminaryRoute(method,target);
    const publicPreliminary = publicPreliminaryRoute(method,target);
    const contactTask = crmContactTaskRoute(method,target);
    if (publicPreliminary !== null) {
      void Promise.all([readiness.requestEffectsReady(), readiness.formSessionReady()]).then(([effectsReady, formReady]) => {
        if (!effectsReady || !formReady) { return deny('NOT_READY'); }
        if (!res.destroyed) {
          readBoundedJson(req, res, next, {
            limit: P05_F_BODY_LIMIT_BYTES,
            decode: null,
            forbidBody: method === 'GET',
          });
        }
      }).catch(() => {
        if (!res.destroyed) { closeAfterProblem(req, res); next(new RequestFailure('NOT_READY')); }
      });
      return;
    }
    if (registryQueryString(method,target) === null && !isRegistryOptions(method,target) && !isDashboard(method,target)
      && !search && !detail && preliminary === null && contactTask === null && !matchP05Route(method,target)) {
      form(req,res,next); return;
    }
    void readiness.requestEffectsReady().then((ready) => {
      if (!ready) { return deny('NOT_READY'); }
      const limit = search ? SEARCH_BODY_BYTES : detail?.resource === 'comments' ? COMMENT_BODY_BYTES : P05_BODY_BYTES;
      if (!res.destroyed) { readBoundedJson(req,res,next,{ limit,
        decode:null, forbidBody:method === 'GET' }); }
    }).catch(() => {
      if (!res.destroyed) { closeAfterProblem(req,res); next(new RequestFailure('NOT_READY')); }
    });
  };
}

function isRegistryOptions(method: string, target: string): boolean {
  return method === 'GET' && target === '/api/v1/requests/filters';
}

function isStaffCommand(operation: P05Operation): operation is StaffCommand {
  return operation === 'startReview' || operation === 'convertCallback' || operation === 'changeDetails'
    || operation === 'recordCoverage' || operation === 'changeContact' || operation === 'readyForDispatch'
    || operation === 'withdrawPhoneStaff' || operation === 'cancelRequestStaff';
}

function sendRead(res: ServerResponse, result: { bytes: Buffer; etag: string }, match: string | undefined) {
  res.setHeader('Cache-Control','no-store, no-transform');
  res.setHeader('ETag',result.etag);
  res.setHeader('X-Request-Id',randomUUID());
  if (match === result.etag) { res.statusCode=304; res.end(); return; }
  res.statusCode=200;
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.end(result.bytes);
}

function sendWrite(res: ServerResponse, result: WriteResult, operation: P05Operation, staff: boolean, created = false) {
  const { receipt } = result;
  const closing = operation === 'cancelRequestF' || operation === 'cancelRequestStaff' || operation === 'withdrawPhoneStaff'
    || operation === 'withdrawPhonePermission';
  const data = closing ? { applied:receipt.applied,version:receipt.version } : staff
    ? { id:receipt.requestId,publicNumber:receipt.publicNumber,status:receipt.status,version:receipt.version }
    : { publicNumber:receipt.publicNumber,status:receipt.status,version:receipt.version };
  res.statusCode=created && !result.replayed ? 201 : 200;
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('X-Request-Id',randomUUID());
  res.end(JSON.stringify({ data }));
}

function writeInput(req: StaffRequest): WriteInput {
  const conditional = header(req,'if-match');
  if (header(req,'if-none-match') !== undefined) { return deny('INVALID_REQUEST'); }
  return { key:header(req,'idempotency-key') ?? '', bytes:Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
    ...(conditional === undefined ? {} : { ifMatch:conditional }) };
}
function conditional(req: StaffRequest): string | undefined {
  if (header(req,'if-match') !== undefined || header(req,'idempotency-key') !== undefined || header(req,'x-csrf-token') !== undefined) {
    return deny('INVALID_REQUEST');
  }
  const none = header(req,'if-none-match');
  if (none !== undefined && parseP05Etag(none) === null) { return deny('INVALID_REQUEST'); }
  return none;
}

/** Explicit route family, exact raw method/path validated before business dispatch.
 * Nest's permissive matching does not decide authorization or semantics. */
@Controller('api/v1')
export class RequestIntakeController {
  constructor(@Inject(REQUEST_INTAKE_HTTP) private readonly deps: HttpDependencies) {}

  @All(['public/callback-requests','public/repair-requests','public/preliminary-intakes','public/preliminary-intakes/:id/status','public/request-session','public/request-session/contact-mode',
    'public/request-session/phone-permissions','public/request-session/cancel','requests','requests/:id','requests/:id/commands/:command',
    'requests/search','requests/:id/card','requests/:id/events','requests/:id/comments','requests/:id/contact-details','crm/dashboard',
    'crm/preliminary-intakes','crm/preliminary-intakes/matches','crm/preliminary-intakes/:id/redeem','crm/preliminary-intakes/:id/cancel',
    'crm/phone-intakes','requests/:id/phone-callbacks/confirm','requests/:id/phone-links','requests/:id/phone-links/:invitationId/cancel',
    'crm/contact-tasks','crm/contact-tasks/:taskId','crm/contact-tasks/:taskId/take','crm/contact-tasks/:taskId/return',
    'crm/contact-tasks/:taskId/close','crm/contact-tasks/:taskId/reveal-phone','crm/contact-tasks/:taskId/replies',
    'requests/:id/messages','requests/:id/undelivered-notifications'])
  async handle(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control','no-store');
    const method = req.method ?? '';
    const target = req.url ?? '';
    const matched = matchP05Route(method,target);
    const registry = registryQueryString(method,target);
    const options = isRegistryOptions(method,target);
    const search = isRegistrySearch(method,target);
    const dashboard = isDashboard(method,target);
    const detail = crmDetail(method,target);
    const preliminary = crmPreliminaryRoute(method,target);
    const publicPreliminary = publicPreliminaryRoute(method,target);
    const contactTask = crmContactTaskRoute(method,target);
    if (matched === null && registry === null && !options && !search && !dashboard && detail === null && preliminary === null && publicPreliminary === null && contactTask === null) {
      return deny('NOT_FOUND');
    }
    if (!await this.deps.readiness.requestEffectsReady()) { return deny('NOT_READY'); }
    for (const key of RAW_HEADERS) { header(req,key); }
    const cookies = header(req,'cookie');
    if (cookies && Buffer.byteLength(cookies,'utf8') > F_MAX_COOKIE_BYTES) { return deny('BODY_TOO_LARGE'); }
    if (header(req,'authorization') !== undefined) { throw new AuthorizationError('UNAUTHORIZED'); }
    const service = this.deps.service;
    if (publicPreliminary !== null) {
      if (!await this.deps.readiness.formSessionReady()) { return deny('NOT_READY'); }
      res.setHeader('Referrer-Policy', 'no-referrer');
      const origin = header(req, 'origin');
      if (publicPreliminary.kind === 'status') {
        if (origin !== undefined && origin !== this.deps.origin) { return deny('FORBIDDEN'); }
        if (['x-csrf-token', 'idempotency-key', 'if-match', 'if-none-match'].some(key => header(req, key) !== undefined)) {
          return deny('INVALID_REQUEST');
        }
        const proof: FProof = {
          selector: header(req, 'x-form-session-id'),
          csrf: undefined,
          cookieHeader: cookies,
          source: req.socket.remoteAddress ?? '',
        };
        const statusData = await service.readPreliminaryStatus(proof, publicPreliminary.preliminaryId);
        sendJson(res, 200, statusData);
        return;
      }
      if (origin !== this.deps.origin) { return deny('FORBIDDEN'); }
      if (!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(header(req, 'content-type') ?? '')) {
        return deny('INVALID_REQUEST');
      }
      if (header(req, 'if-match') !== undefined || header(req, 'if-none-match') !== undefined) {
        return deny('INVALID_REQUEST');
      }
      const key = header(req, 'idempotency-key') ?? '';
      const rawBody = parseJsonObject(req);
      assertAllowedKeys(rawBody, ['draft'], ['publicationIds']);
      const rawDraft = rawBody['draft'];
      if (rawDraft === null || typeof rawDraft !== 'object' || Array.isArray(rawDraft)) {
        return deny('INVALID_REQUEST');
      }
      const rawPubs = rawBody['publicationIds'];
      if (rawPubs !== undefined && (!Array.isArray(rawPubs) || rawPubs.some((v) => typeof v !== 'string'))) {
        return deny('INVALID_REQUEST');
      }
      const proof: FProof = {
        selector: header(req, 'x-form-session-id'),
        csrf: header(req, 'x-csrf-token'),
        cookieHeader: cookies,
        source: req.socket.remoteAddress ?? '',
      };
      const result = await service.createPreliminary(proof, {
        key,
        draft: rawDraft as CreatePreliminaryInput['draft'],
        ...(rawPubs === undefined ? {} : { publicationIds: rawPubs as readonly string[] }),
      });
      sendJson(res, result.replayed ? 200 : 201, {
        preliminaryId: result.preliminaryId,
        code: result.code,
        version: result.version,
        replayed: result.replayed,
        expiresAt: result.expiresAt,
        serviceNumber: result.serviceNumber,
      });
      return;
    }
    if (search) {
      // JSON plus a non-simple header and an exact Origin bind this sensitive POST to the web app.
      if (header(req,'origin') !== this.deps.staff.origin || header(req,'x-auth-request') !== '1') { return deny('FORBIDDEN'); }
      if (['x-form-session-id','x-csrf-token','idempotency-key','if-match','if-none-match'].some(key => header(req,key) !== undefined)) {
        return deny('INVALID_REQUEST');
      }
      const token = sessionToken(req);
      const data = await service.searchStaffRegistry({ kind:'staff-web',token },Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      res.setHeader('Cache-Control','no-store, no-transform');
      res.setHeader('Content-Type','application/json; charset=utf-8');
      res.setHeader('X-Request-Id',randomUUID());
      res.statusCode=200;
      res.end(JSON.stringify({ data }));
      return;
    }
    if (detail?.resource === 'comments' && method === 'POST') {
      if (header(req,'x-form-session-id') !== undefined) { return deny('INVALID_REQUEST'); }
      const token = sessionToken(req);
      requireMutation(req,token,this.deps.staff);
      const result = await service.addStaffComment({ kind:'staff-web',token },detail.id,writeInput(req));
      res.setHeader('Content-Type','application/json; charset=utf-8');
      res.setHeader('X-Request-Id',randomUUID());
      res.statusCode = result.replayed ? 200 : 201;
      res.end(JSON.stringify({ data:result.data }));
      return;
    }
    if (preliminary !== null) {
      if (header(req,'x-form-session-id') !== undefined || header(req,'if-none-match') !== undefined) {
        return deny('INVALID_REQUEST');
      }
      const token = sessionToken(req);
      const proof = { kind:'staff-web' as const,token };
      if (preliminary.kind === 'list') {
        expectExactOrigin(req,this.deps.staff.origin);
        crmContractVersion(req);
        if (['x-csrf-token','idempotency-key','if-match'].some(key => header(req,key) !== undefined)) {
          return deny('INVALID_REQUEST');
        }
        const data = await service.listPreliminary(proof, parsePreliminaryQuery(preliminary.query));
        if (header(req,'x-auth-request') === '1') {
          res.setHeader('X-Staff-CSRF',staffSessionCsrf(token,this.deps.staff.csrfSecret));
        }
        sendJson(res,200,data);
        return;
      }
      if (preliminary.kind === 'matches') {
        if (header(req,'origin') !== this.deps.staff.origin || header(req,'x-auth-request') !== '1') { return deny('FORBIDDEN'); }
        if (header(req,'if-match') !== undefined || header(req,'idempotency-key') !== undefined) {
          return deny('INVALID_REQUEST');
        }
        if (!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(header(req,'content-type') ?? '')) {
          return deny('INVALID_REQUEST');
        }
        const body = parseJsonObject(req);
        assertAllowedKeys(body, ['cityId', 'code']);
        if (typeof body['cityId'] !== 'string' || typeof body['code'] !== 'string') { return deny('INVALID_REQUEST'); }
        sendJson(res,200,await service.matchPreliminary(proof,{ cityId:body['cityId'], code:body['code'] }));
        return;
      }
      requireMutation(req,token,this.deps.staff);
      const body = parseJsonObject(req);
      const key = header(req,'idempotency-key') ?? '';
      if (preliminary.kind === 'redeem') {
        const ifMatch = parseVersionIfMatch(header(req,'if-match'));
        assertAllowedKeys(body, ['cityId', 'code', 'contact', 'evidenceId'], ['changes']);
        if (typeof body['cityId'] !== 'string' || typeof body['code'] !== 'string' || typeof body['evidenceId'] !== 'string'
          || body['contact'] === null || typeof body['contact'] !== 'object' || Array.isArray(body['contact'])) {
          return deny('INVALID_REQUEST');
        }
        type RedeemInput = Parameters<RequestIntake['redeemPreliminary']>[1];
        const result = await service.redeemPreliminary(proof,{
          preliminaryId:preliminary.preliminaryId, cityId:body['cityId'], code:body['code'],
          key, ifMatch, contact:body['contact'] as RedeemInput['contact'], evidenceId:body['evidenceId'],
          ...(body['changes'] !== undefined ? { changes:body['changes'] as NonNullable<RedeemInput['changes']> } : {}),
        });
        sendJson(res,200,{
          requestId:result.requestId, publicNumber:result.publicNumber, status:result.status,
          version:result.version, commandEtag:result.commandEtag, contactRevisionId:result.contactRevisionId,
          replayed:result.replayed,
        });
        return;
      }
      if (preliminary.kind === 'cancel') {
        const ifMatch = parseVersionIfMatch(header(req,'if-match'));
        assertAllowedKeys(body, ['reason']);
        if (typeof body['reason'] !== 'string') { return deny('INVALID_REQUEST'); }
        sendJson(res,200,await service.cancelPreliminary(proof,{
          preliminaryId:preliminary.preliminaryId, key, ifMatch, reason:body['reason'],
        }));
        return;
      }
      if (preliminary.kind === 'phoneIntake') {
        if (header(req,'if-match') !== undefined) { return deny('INVALID_REQUEST'); }
        const keys = Object.keys(body);
        if (keys.length !== 2 || typeof body['cityId'] !== 'string' || !UUID.test(body['cityId']) || !Object.hasOwn(body,'request')) {
          return deny('INVALID_REQUEST');
        }
        const result = await service.createPhoneIntake(proof,{ cityId:body['cityId'], key, body:body['request'] });
        sendJson(res,result.replayed ? 200 : 201,{
          requestId:result.requestId, publicNumber:result.publicNumber, status:result.status,
          version:result.version, commandEtag:result.commandEtag, contactRevisionId:result.contactRevisionId,
          replayed:result.replayed,
        });
        return;
      }
      const ifMatch = requireP05IfMatch(header(req,'if-match'));
      if (preliminary.kind === 'confirmCallback') {
        assertAllowedKeys(body, ['contactRevisionId', 'callRef']);
        if (typeof body['contactRevisionId'] !== 'string' || typeof body['callRef'] !== 'string') {
          return deny('INVALID_REQUEST');
        }
        const result = await service.confirmPhoneCallback(proof,{
          requestId:preliminary.requestId, key, ifMatch,
          contactRevisionId:body['contactRevisionId'], callRef:body['callRef'],
        });
        sendJson(res,200,{
          requestId:result.requestId, version:result.version, contactRevisionId:result.contactRevisionId,
          commandEtag:result.commandEtag, replayed:result.replayed,
        });
        return;
      }
      if (preliminary.kind === 'issuePhoneLink') {
        assertAllowedKeys(body, ['contactRevisionId', 'callRef']);
        if (typeof body['contactRevisionId'] !== 'string' || typeof body['callRef'] !== 'string') {
          return deny('INVALID_REQUEST');
        }
        sendJson(res,200,await service.issuePhoneLink(proof,{
          requestId:preliminary.requestId, key, ifMatch,
          contactRevisionId:body['contactRevisionId'], callRef:body['callRef'],
        }));
        return;
      }
      assertAllowedKeys(body, ['contactRevisionId']);
      if (typeof body['contactRevisionId'] !== 'string') { return deny('INVALID_REQUEST'); }
      sendJson(res,200,await service.cancelPhoneLink(proof,{
        requestId:preliminary.requestId, invitationId:preliminary.invitationId, key, ifMatch,
        contactRevisionId:body['contactRevisionId'],
      }));
      return;
    }
    if (contactTask !== null) {
      if (header(req,'x-form-session-id') !== undefined || header(req,'if-none-match') !== undefined) {
        return deny('INVALID_REQUEST');
      }
      const token = sessionToken(req);
      const proof = { kind:'staff-web' as const, token };
      if (contactTask.kind === 'listTasks' || contactTask.kind === 'readTask'
        || contactTask.kind === 'listMessages' || contactTask.kind === 'listUndelivered') {
        expectExactOrigin(req,this.deps.staff.origin);
        crmContractVersion(req);
        if (['x-csrf-token','idempotency-key','if-match'].some(key => header(req,key) !== undefined)) {
          return deny('INVALID_REQUEST');
        }
        if (contactTask.kind === 'listTasks') {
          const data = await service.listContactTasks(proof,parseContactTasksQuery(contactTask.query));
          if (header(req,'x-auth-request') === '1') {
            res.setHeader('X-Staff-CSRF',staffSessionCsrf(token,this.deps.staff.csrfSecret));
          }
          sendJson(res,200,data);
          return;
        }
        if (contactTask.kind === 'readTask') {
          sendJson(res,200,await service.readContactTask(proof,contactTask.taskId));
          return;
        }
        if (contactTask.kind === 'listMessages') {
          sendJson(res,200,await service.listStaffMessages(proof,contactTask.requestId));
          return;
        }
        sendJson(res,200,await service.readStaffUndeliveredNotifications(proof,contactTask.requestId));
        return;
      }
      if (contactTask.kind === 'revealPhone') {
        if (header(req,'origin') !== this.deps.staff.origin || header(req,'x-auth-request') !== '1') { return deny('FORBIDDEN'); }
        if (['x-csrf-token','idempotency-key','if-match'].some(key => header(req,key) !== undefined)) {
          return deny('INVALID_REQUEST');
        }
        const revealBody = tryParseJsonObject(req);
        const invalidBody = revealBody === null || !hasAllowedKeys(revealBody, []);
        sendJson(res,200,await service.readCallbackNumber(proof,contactTask.taskId,invalidBody ? { invalidBody:true } : undefined));
        return;
      }
      requireMutation(req,token,this.deps.staff);
      const body = tryParseJsonObject(req);
      if (contactTask.kind === 'takeTask' || contactTask.kind === 'returnTask' || contactTask.kind === 'closeTask') {
        if (header(req,'idempotency-key') !== undefined) { return deny('INVALID_REQUEST'); }
        const cond = parseOptionalVersionIfMatch(header(req,'if-match'));
        if (contactTask.kind === 'takeTask') {
          const invalidBody = body === null || !hasAllowedKeys(body, []);
          sendJson(res,200,await service.takeContactTask(proof,{
            taskId:contactTask.taskId, expectedVersion:cond.expectedVersion,
            ...(cond.preconditionRequired ? { preconditionRequired:true } : {}),
            ...(invalidBody ? { invalidBody:true } : {}),
          }));
          return;
        }
        if (contactTask.kind === 'returnTask') {
          const invalidBody = body === null || !hasAllowedKeys(body, []);
          sendJson(res,200,await service.returnContactTask(proof,{
            taskId:contactTask.taskId, expectedVersion:cond.expectedVersion,
            ...(cond.preconditionRequired ? { preconditionRequired:true } : {}),
            ...(invalidBody ? { invalidBody:true } : {}),
          }));
          return;
        }
        const validOutcome = body !== null && hasAllowedKeys(body, ['outcome']) && typeof body['outcome'] === 'string';
        sendJson(res,200,await service.closeContactTask(proof,{
          taskId:contactTask.taskId, expectedVersion:cond.expectedVersion,
          outcome:(validOutcome ? body['outcome'] : '') as ContactTaskOutcome,
          ...(cond.preconditionRequired ? { preconditionRequired:true } : {}),
          ...(!validOutcome ? { invalidBody:true } : {}),
        }));
        return;
      }
      const key = header(req,'idempotency-key') ?? '';
      if (contactTask.kind === 'replyTask') {
        const validText = body !== null && hasAllowedKeys(body, ['text']) && typeof body['text'] === 'string';
        const invalidBody = !validText || header(req,'if-match') !== undefined;
        sendJson(res,200,await service.replyToInquiry(proof,{
          taskId:contactTask.taskId, text:validText ? (body['text'] as string) : '', idempotencyKey:key,
          ...(invalidBody ? { invalidBody:true } : {}),
        }));
        return;
      }
      const cond = parseOptionalVersionIfMatch(header(req,'if-match'));
      const validBody =
        body !== null
        && hasAllowedKeys(body, ['text', 'visibility'])
        && typeof body['text'] === 'string'
        && (body['visibility'] === 'CLIENT' || body['visibility'] === 'INTERNAL');
      sendJson(res,200,await service.sendStaffMessage(proof,{
        requestId:contactTask.requestId,
        text:validBody ? (body['text'] as string) : '',
        visibility:(validBody ? body['visibility'] : 'CLIENT') as MessageVisibility,
        expectedVersion:cond.expectedVersion,
        idempotencyKey:key,
        ...(cond.preconditionRequired ? { preconditionRequired:true } : {}),
        ...(!validBody ? { invalidBody:true } : {}),
      }));
      return;
    }
    if (registry !== null || options || dashboard || detail !== null) {
      expectExactOrigin(req,this.deps.staff.origin);
      const contractVersion = crmContractVersion(req);
      const token = sessionToken(req);
      if ((registry !== null && (registry.length > 2048 || registry.includes('#')))
        || ['x-form-session-id','x-csrf-token','idempotency-key','if-match','if-none-match'].some(key => header(req,key) !== undefined)) {
        return deny('INVALID_REQUEST');
      }
      const proof = { kind:'staff-web' as const,token };
      let data: unknown;
      if (dashboard) {
        data = await service.readStaffDashboard(proof);
      } else if (detail?.resource === 'card') {
        res.setHeader('Vary','X-CRM-Contract-Version');
        const result = await service.readStaffCard(proof,detail.id,contractVersion);
        data = result.data;
        if (result.commandEtag) { res.setHeader('X-Command-ETag',result.commandEtag); }
        if ('canStartReview' in result.data && result.data.canStartReview && header(req,'x-auth-request') === '1') {
          res.setHeader('X-Command-CSRF',staffSessionCsrf(token,this.deps.staff.csrfSecret));
        }
        if (result.canAddComment && header(req,'x-auth-request') === '1') {
          res.setHeader('X-Comment-CSRF',staffSessionCsrf(token,this.deps.staff.csrfSecret));
        }
        if (contractVersion === 'p07-v1' && 'id' in result.data && header(req,'x-auth-request') === '1') {
          res.setHeader('X-Staff-CSRF',staffSessionCsrf(token,this.deps.staff.csrfSecret));
        }
      } else if (detail?.resource === 'events') {
        data = await service.readStaffTimeline(proof,detail.id);
      } else if (detail?.resource === 'comments') {
        data = await service.readStaffComments(proof,detail.id);
      } else if (detail?.resource === 'contact-details') {
        if (header(req,'x-auth-request') !== '1') { return deny('FORBIDDEN'); }
        data = await service.readStaffContact(proof,detail.id);
      } else {
        if (registry === null) { data = await service.readStaffRegistryOptions(proof); }
        else {
          res.setHeader('Vary','X-CRM-Contract-Version');
          const query = new URLSearchParams(registry);
          const link = parseDashboardLink(query);
          data = link
            ? await service.readStaffDashboardPage(proof,link)
            : await service.readStaffRegistry(proof,parseRegistryQuery(query),contractVersion);
        }
      }
      sendJson(res,200,data);
      return;
    }
    if (matched === null) { return deny('NOT_FOUND'); }
    const op = matched.operation;
    if (op === 'readRequestSession' || op === 'createCallback' || op === 'createRepair' || op === 'chooseCallback'
      || op === 'withdrawPhonePermission' || op === 'cancelRequestF') {
      const origin = header(req,'origin');
      if (origin !== this.deps.origin && (op !== 'readRequestSession' || origin !== undefined)) { return deny('FORBIDDEN'); }
      const proof: FProof = { selector:header(req,'x-form-session-id'),csrf:header(req,'x-csrf-token'),cookieHeader:cookies,
        source:req.socket.remoteAddress ?? '' };
      if (op === 'readRequestSession') { sendRead(res,await service.readForm(proof),conditional(req)); }
      else if (op === 'createCallback' || op === 'createRepair') { sendWrite(res,await service.submitForm(op,proof,writeInput(req)),op,false,true); }
      else { sendWrite(res,await service.commandForm(op,proof,writeInput(req)),op,false); }
      return;
    }
    if (header(req,'x-form-session-id') !== undefined) { return deny('INVALID_REQUEST'); }
    const token = sessionToken(req);
    const staff = { kind:'staff-web' as const,token };
    if (op === 'readStaffRequest') {
      expectExactOrigin(req,this.deps.staff.origin);
      crmContractVersion(req);
      const result = await service.readStaff(staff,matched.params.id);
      sendRead(res,result,conditional(req));
      return;
    }
    requireMutation(req,token,this.deps.staff);
    if (op === 'createManualRequest') { sendWrite(res,await service.submitStaff(staff,writeInput(req)),op,true,true); return; }
    if (isStaffCommand(op) && 'id' in matched.params && typeof matched.params.id === 'string') {
      sendWrite(res,await service.commandStaff(op,staff,matched.params.id,writeInput(req)),op,true);
      return;
    }
    deny('NOT_FOUND');
  }
}

const CLOSED_CODES: Readonly<Record<number,P05ProblemCode>> = { 400:'MALFORMED',401:'UNAUTHORIZED',403:'FORBIDDEN',404:'NOT_FOUND',
  408:'REQUEST_TIMEOUT',409:'CONFLICT',410:'LINK_EXPIRED',412:'VERSION_MISMATCH',413:'BODY_TOO_LARGE',415:'UNSUPPORTED_MEDIA_TYPE',422:'SEMANTIC',
  428:'PRECONDITION_REQUIRED',429:'QUOTA',500:'INTERNAL_ERROR',503:'NOT_READY' };

/** In the new T routes never serialize a throwable, body, token or driver message. */
@Catch()
export class IntakeProblemFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<ServerResponse>();
    if (res.destroyed || res.headersSent) { return; }
    let status = error instanceof HttpException ? error.getStatus() : 500;
    if (error instanceof FormSessionError) {
      status = { MALFORMED:400,ORIGIN:403,CSRF:403,UNAUTHENTICATED:401,FORBIDDEN:403,NOT_FOUND:404,
        CONFLICT:409,PAYLOAD_TOO_LARGE:413,UNSUPPORTED_MEDIA:415,UNPROCESSABLE:422,QUOTA:429,UNAVAILABLE:503,PII_REJECTED:400 }[error.code];
    }
    if (error instanceof AuthorizationError) {
      status = error.code === 'UNAUTHORIZED' ? 401
        : (error.code === 'FORBIDDEN' || error.code === 'PASSWORD_CHANGE_REQUIRED') ? 403 : 503;
    }
    if (error instanceof FormSessionAuthError && error.clearCookieName !== null) {
      res.setHeader('Set-Cookie',formatHostCookie(error.clearCookieName,'',0));
    }
    const mapped = CLOSED_CODES[status];
    if (mapped === undefined) { status = 500; }
    const code = error instanceof AuthorizationError && error.code === 'PASSWORD_CHANGE_REQUIRED'
      ? 'PASSWORD_CHANGE_REQUIRED'
      : error instanceof RequestFailure && Object.hasOwn(P05_PROBLEM_STATUS,error.code)
        ? error.code : mapped ?? 'INTERNAL_ERROR';
    res.statusCode=status;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/problem+json');
    res.end(JSON.stringify({ type:'about:blank',title:code,status,code,requestId:randomUUID() }));
  }
}
