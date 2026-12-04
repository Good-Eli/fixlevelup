import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  Catch, Controller, Get, HttpException, Inject, Param, Patch, Post, Req, Res, UseFilters,
} from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import type { Pool } from 'pg';
import { expectExactOrigin, header, requireMutation, sessionToken } from '../../auth/http.js';
import type { StaffRequest } from '../../auth/http.js';
import { WEB_AUTH_HTTP_CONFIG } from '../../auth/web-auth.controller.js';
import type { WebAuthHttpConfig } from '../../auth/web-auth.controller.js';
import { AUTHORIZATION_SERVICE } from '../../authz/authorization.resources.js';
import {
  AuthorizationError, CHANNEL_EVIDENCE_FORBIDDEN, ChannelEvidenceForbidden,
} from '../../authz/authorization.service.js';
import type { ChannelAdminAuthorizationApi, ChannelAdminContext } from '../../authz/authorization.service.js';
import type { ChannelAdminCapability } from '../../authz/capability.js';
import {
  abortChannelLiveAcceptanceRun, createChannelConnection, recordChannelCapabilityEvidence,
  requestChannelReadinessChecks, reviseChannelConnectionConfiguration, revokeChannelCapabilityEvidence,
  revokeLiveAcceptance, setChannelConnectionState, setChannelMaintenance, startChannelLiveAcceptance,
} from './connection-commands.js';
import {
  etagOf, parseCapabilityEvidence, parseCheckRuns, parseCreateConnection, parseCreateDraft,
  parseMaintenance, parsePolicy, parseProvider, parsePublish, parseReason,
  parseReviseConfiguration, parseRevokeLive, parseStartLive, parseUpdateDraft, parseValidatePublication, uuidValue,
} from './dto.js';
import { ChannelAdminFailure, refuse } from './errors.js';
import { commandRequest } from './journal.js';
import type { AdminCommand, ChannelAdminConfig } from './journal.js';
import {
  createChannelOptionDraft, publishChannelCatalog, updateChannelOptionDraft, updateChannelPolicy,
  validateChannelPublication,
} from './option-commands.js';
import type { AppliedOutcome, ReadinessBlocker } from './types.js';
import {
  listChannelConnections, readChannelConnection, readChannelOptionsCatalog, readChannelOptionsHistory,
  readChannelPolicy, readPublicCustomerChannels,
} from './views.js';

export const CHANNEL_ADMIN_CONFIG = Symbol('CHANNEL_ADMIN_CONFIG');
export const CHANNEL_ADMIN_POOL = Symbol('CHANNEL_ADMIN_POOL');

function envelope<T>(data: T): { data: T; meta: { requestId: string } } {
  return { data, meta: { requestId: randomUUID() } };
}

function assertNoGetBody(req: StaffRequest): void {
  const contentLength = header(req, 'content-length');
  const hasLength = contentLength !== undefined && contentLength !== '0';
  if (req.body !== undefined || hasLength || header(req, 'transfer-encoding') !== undefined) {
    refuse('CHANNEL_EVIDENCE_INVALID');
  }
}

function queryParams(req: StaffRequest, allowed: readonly string[]): URLSearchParams {
  const raw = req.url ?? '';
  const idx = raw.indexOf('?');
  const params = new URLSearchParams(idx < 0 ? '' : raw.slice(idx + 1));
  const allowedSet = new Set(allowed);
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowedSet.has(key) || seen.has(key)) { refuse('CHANNEL_EVIDENCE_INVALID'); }
    seen.add(key);
  }
  return params;
}

function parsePositiveIntQuery(value: string | null, min: number, max: number): number | undefined {
  if (value === null) { return undefined; }
  if (!/^[1-9][0-9]*$/.test(value)) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) { return refuse('CHANNEL_EVIDENCE_INVALID'); }
  return parsed;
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

@Catch()
export class ChannelAdminProblemFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    if (response.headersSent || response.destroyed) { return; }
    response.setHeader('Cache-Control', 'no-store');
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let blockers: readonly ReadinessBlocker[] | undefined;
    if (exception instanceof ChannelAdminFailure) {
      status = exception.getStatus();
      code = exception.code;
      blockers = exception.blockers;
    } else if (exception instanceof ChannelEvidenceForbidden) {
      status = 403;
      code = CHANNEL_EVIDENCE_FORBIDDEN;
    } else if (exception instanceof AuthorizationError) {
      if (exception.code === 'UNAUTHORIZED') {
        status = 401;
        code = 'UNAUTHORIZED';
      } else if (exception.code === 'FORBIDDEN') {
        status = 403;
        code = CHANNEL_EVIDENCE_FORBIDDEN;
      }
    } else if (exception instanceof HttpException) {
      const proposed = exception.getStatus();
      status = proposed >= 400 && proposed <= 599 ? proposed : 500;
      code = status === 401 ? 'UNAUTHORIZED'
        : status === 403 ? 'FORBIDDEN'
          : status === 404 ? 'NOT_FOUND'
            : status === 400 ? 'CHANNEL_EVIDENCE_INVALID'
              : status === 428 ? 'PRECONDITION_REQUIRED'
                : status === 412 ? 'PRECONDITION_FAILED'
                  : 'REQUEST_REJECTED';
    }
    response.statusCode = status;
    response.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
    response.end(JSON.stringify({
      type: 'about:blank',
      title: code,
      status,
      code,
      ...(blockers ? { blockers } : {}),
      requestId: randomUUID(),
    }));
  }
}

@Controller('api/v1')
@UseFilters(ChannelAdminProblemFilter)
export class ChannelAdminController {
  constructor(
    @Inject(AUTHORIZATION_SERVICE) private readonly authz: ChannelAdminAuthorizationApi,
    @Inject(WEB_AUTH_HTTP_CONFIG) private readonly webConfig: WebAuthHttpConfig,
    @Inject(CHANNEL_ADMIN_CONFIG) private readonly config: ChannelAdminConfig,
  ) {}

  private runRead<T>(
    req: StaffRequest,
    capability: ChannelAdminCapability,
    fn: (ctx: ChannelAdminContext) => Promise<T>,
  ): Promise<T> {
    assertNoGetBody(req);
    expectExactOrigin(req, this.webConfig.origin);
    const token = sessionToken(req);
    return this.authz.withChannelAdmin({ kind: 'staff-web', token }, [capability], fn);
  }

  private runMutation<B>(
    req: StaffRequest,
    capability: ChannelAdminCapability,
    command: AdminCommand,
    targetRef: () => string,
    requiresIfMatch: boolean,
    parseBody: (raw: unknown) => B,
    execute: (ctx: ChannelAdminContext, cmd: ReturnType<typeof commandRequest<B>>) => Promise<AppliedOutcome>,
  ): Promise<AppliedOutcome> {
    const token = sessionToken(req);
    requireMutation(req, token, this.webConfig);
    return this.authz.withChannelAdmin({ kind: 'staff-web', token }, [capability], async (ctx) => {
      const ref = targetRef();
      const headers = {
        idempotencyKey: header(req, 'idempotency-key'),
        ifMatch: header(req, 'if-match'),
      };
      // Validate header syntax (400 Idempotency-Key / 428 If-Match) BEFORE parsing the JSON body (§4.2 step 1).
      commandRequest(command, ref, headers, undefined, requiresIfMatch);
      const body = parseBody(req.body);
      const cmd = commandRequest(command, ref, headers, body, requiresIfMatch);
      return execute(ctx, cmd);
    });
  }

  @Get('channel-connections')
  async listConnections(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const dto = await this.runRead(req, 'channels.connections.read', (ctx) =>
      listChannelConnections(ctx.client, this.config));
    sendJson(res, 200, dto);
  }

  @Get('channel-connections/:id')
  async readConnection(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const dto = await this.runRead(req, 'channels.connections.read', (ctx) =>
      readChannelConnection(ctx.client, this.config, uuidValue(idParam)));
    sendJson(res, 200, dto, etagOf(dto.rowVersion));
  }

  @Post('channel-connections')
  async createConnection(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.connections.manage', 'CreateChannelConnection',
      () => 'new', false, parseCreateConnection,
      (ctx, cmd) => createChannelConnection(ctx.client, { staffId: ctx.staffId }, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-connections/:id/configurations')
  async reviseConfiguration(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.connections.manage', 'ReviseChannelConnectionConfiguration',
      () => uuidValue(idParam), true, parseReviseConfiguration,
      (ctx, cmd) => reviseChannelConnectionConfiguration(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-connections/:id/check-runs')
  async requestCheckRuns(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.readiness.run', 'RequestChannelReadinessChecks',
      () => uuidValue(idParam), true, parseCheckRuns,
      (ctx, cmd) => requestChannelReadinessChecks(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-connections/:id/capability-evidence')
  async recordCapabilityEvidence(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.evidence.attest', 'RecordChannelCapabilityEvidence',
      () => uuidValue(idParam), true, parseCapabilityEvidence,
      (ctx, cmd) => recordChannelCapabilityEvidence(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-capability-evidence/:id/revocations')
  async revokeCapabilityEvidence(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.evidence.attest', 'RevokeChannelCapabilityEvidence',
      () => uuidValue(idParam), false, parseReason,
      (ctx, cmd) => revokeChannelCapabilityEvidence(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome);
  }

  @Post('channel-connections/:id/live-acceptance-runs')
  async startLiveAcceptance(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.live.acceptance.run', 'StartChannelLiveAcceptance',
      () => uuidValue(idParam), true, parseStartLive,
      (ctx, cmd) => startChannelLiveAcceptance(ctx.client, { staffId: ctx.staffId }, this.config, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-live-acceptance-runs/:id/abort')
  async abortLiveAcceptance(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.live.acceptance.run', 'AbortChannelLiveAcceptanceRun',
      () => uuidValue(idParam), false, parseReason,
      (ctx, cmd) => abortChannelLiveAcceptanceRun(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, 200, outcome);
  }

  @Post('channel-live-acceptances/:id/revocations')
  async revokeLive(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.live.acceptance.run', 'RevokeLiveAcceptance',
      () => uuidValue(idParam), false, parseRevokeLive,
      (ctx, cmd) => revokeLiveAcceptance(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome);
  }

  @Post('channel-connections/:id/maintenance')
  async setMaintenance(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.maintenance.manage', 'SetChannelMaintenance',
      () => uuidValue(idParam), true, parseMaintenance,
      (ctx, cmd) => setChannelMaintenance(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, cmd));
    sendJson(res, 200, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-connections/:id/suspensions')
  async suspendConnection(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.connections.manage', 'SuspendChannelConnection',
      () => uuidValue(idParam), true, parseReason,
      (ctx, cmd) => setChannelConnectionState(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, 'SUSPENDED', cmd));
    sendJson(res, 200, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('channel-connections/:id/resumptions')
  async resumeConnection(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('id') idParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.connections.manage', 'ResumeChannelConnection',
      () => uuidValue(idParam), true, parseReason,
      (ctx, cmd) => setChannelConnectionState(ctx.client, { staffId: ctx.staffId }, cmd.targetRef, 'ACTIVE', cmd));
    sendJson(res, 200, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Get('settings/customer-channel-options')
  async readOptionsCatalog(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const params = queryParams(req, ['purpose']);
    const purpose = params.get('purpose');
    if (purpose !== null && purpose !== 'REQUEST_CONFIRMATION') { refuse('CHANNEL_EVIDENCE_INVALID'); }
    const dto = await this.runRead(req, 'channels.options.read', (ctx) =>
      readChannelOptionsCatalog(ctx.client, this.config));
    sendJson(res, 200, dto, etagOf(dto.rowVersion));
  }

  @Get('settings/customer-channel-options/history')
  async readOptionsHistory(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const params = queryParams(req, ['limit', 'cursor']);
    const limit = parsePositiveIntQuery(params.get('limit'), 1, 100) ?? 20;
    const cursor = parsePositiveIntQuery(params.get('cursor'), 1, Number.MAX_SAFE_INTEGER);
    const dto = await this.runRead(req, 'channels.options.read', (ctx) =>
      readChannelOptionsHistory(ctx.client, limit, cursor));
    sendJson(res, 200, dto);
  }

  @Post('settings/customer-channel-options/:provider/drafts')
  async createOptionDraft(@Req() req: StaffRequest, @Res() res: ServerResponse, @Param('provider') providerParam: string): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.options.manage', 'CreateChannelOptionDraft',
      () => parseProvider(providerParam), false, parseCreateDraft,
      (ctx, cmd) => createChannelOptionDraft(ctx.client, { staffId: ctx.staffId }, parseProvider(providerParam), cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Patch('settings/customer-channel-options/:provider/drafts/:id')
  async updateOptionDraft(
    @Req() req: StaffRequest,
    @Res() res: ServerResponse,
    @Param('provider') providerParam: string,
    @Param('id') idParam: string,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.options.manage', 'UpdateChannelOptionDraft',
      () => `${parseProvider(providerParam)}/${uuidValue(idParam)}`, true, parseUpdateDraft,
      (ctx, cmd) => updateChannelOptionDraft(ctx.client, { staffId: ctx.staffId },
        parseProvider(providerParam), uuidValue(idParam), cmd));
    sendJson(res, 200, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Post('settings/customer-channel-options/publications/validate')
  async validatePublication(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const token = sessionToken(req);
    requireMutation(req, token, this.webConfig);
    const dto = await this.authz.withChannelAdmin({ kind: 'staff-web', token }, ['channels.options.read'], async (ctx) => {
      if (header(req, 'idempotency-key') !== undefined || header(req, 'if-match') !== undefined) {
        refuse('CHANNEL_EVIDENCE_INVALID');
      }
      const body = parseValidatePublication(req.body);
      return validateChannelPublication(ctx.client, this.config, body);
    });
    sendJson(res, 200, dto);
  }

  @Post('settings/customer-channel-options/publications')
  async publishCatalog(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.options.publish', 'PublishChannelCatalog',
      () => 'catalog', true, parsePublish,
      (ctx, cmd) => publishChannelCatalog(ctx.client, { staffId: ctx.staffId }, this.config, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }

  @Get('settings/customer-channels/policy')
  async readPolicy(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const dto = await this.runRead(req, 'channels.options.read', (ctx) => readChannelPolicy(ctx.client));
    sendJson(res, 200, dto, etagOf(dto.rowVersion));
  }

  @Post('settings/customer-channels/policy-versions')
  async updatePolicy(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    queryParams(req, []);
    const outcome = await this.runMutation(req, 'channels.settings.manage', 'UpdateChannelPolicy',
      () => 'policy', true, parsePolicy,
      (ctx, cmd) => updateChannelPolicy(ctx.client, { staffId: ctx.staffId }, cmd));
    sendJson(res, outcome.replayed ? 200 : 201, outcome, outcome.rowVersion !== undefined ? etagOf(outcome.rowVersion) : undefined);
  }
}

@Controller('api/v1/public/customer-channels')
@UseFilters(ChannelAdminProblemFilter)
export class PublicCustomerChannelsController {
  constructor(
    @Inject(CHANNEL_ADMIN_POOL) private readonly pool: Pick<Pool, 'connect'>,
    @Inject(CHANNEL_ADMIN_CONFIG) private readonly config: ChannelAdminConfig,
  ) {}

  @Get()
  async listPublic(@Req() req: StaffRequest, @Res() res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    assertNoGetBody(req);
    const params = queryParams(req, ['purpose']);
    if (params.get('purpose') !== 'REQUEST_CONFIRMATION') { refuse('CHANNEL_EVIDENCE_INVALID'); }
    const client = await this.pool.connect();
    try {
      const dto = await readPublicCustomerChannels(client, this.config);
      sendJson(res, 200, dto);
    } finally {
      client.release();
    }
  }
}
