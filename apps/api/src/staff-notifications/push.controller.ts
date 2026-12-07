import { Controller, Delete, Get, Header, HttpCode, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { bodyFields, envelope } from '../auth/http.js';
import { WEB_AUTH_HTTP_CONFIG } from '../auth/web-auth.controller.js';
import type { WebAuthHttpConfig } from '../auth/web-auth.controller.js';
import { StaffWebAuthGuard } from '../authz/authorization.guard.js';
import { authFailure, deleteMutation, mutation, proof, readOrigin, uuid } from '../authz/rbac-http.js';
import type { RbacRequest } from '../authz/rbac-http.js';
import { RequireCapability } from '../authz/require-capability.decorator.js';
import { problemHttpException } from '../runtime/problem.filter.js';
import { StaffPushService } from './push.service.js';
import type { RegisterPushSubscriptionInput } from './push.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseSubscriptionId(raw: string): string {
  if (!UUID_RE.test(raw)) {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  return raw.toLowerCase();
}

function parseRegisterBody(body: unknown): RegisterPushSubscriptionInput {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  const obj = body as Record<string, unknown>;
  const allowed = new Set(['endpoint', 'keys', 'deviceLabel']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw problemHttpException(400, 'INVALID_INPUT');
    }
  }
  const endpoint = obj['endpoint'];
  const rawKeys = obj['keys'];
  if (typeof endpoint !== 'string' || rawKeys === null || typeof rawKeys !== 'object' || Array.isArray(rawKeys)) {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  const keysObj = rawKeys as Record<string, unknown>;
  const keyNames = Object.keys(keysObj);
  if (keyNames.length !== 2 || typeof keysObj['p256dh'] !== 'string' || typeof keysObj['auth'] !== 'string') {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  const deviceLabel = obj['deviceLabel'];
  if (deviceLabel !== undefined && deviceLabel !== null && typeof deviceLabel !== 'string') {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  return {
    endpoint,
    keys: {
      p256dh: keysObj['p256dh'],
      auth: keysObj['auth'],
    },
    ...(deviceLabel !== undefined ? { deviceLabel } : {}),
  };
}

function currentStaffSession(req: RbacRequest): { readonly staffId: string; readonly sessionId?: string | undefined } {
  const staffId = uuid(req.principal?.staffId);
  const sessionId = req.principal?.kind === 'staff-web' ? req.principal.sessionId : undefined;
  return { staffId, sessionId };
}

@Controller('api/v1/staff/push-subscriptions')
@UseGuards(StaffWebAuthGuard)
export class StaffPushController {
  constructor(
    @Inject(StaffPushService) private readonly service: StaffPushService,
    @Inject(WEB_AUTH_HTTP_CONFIG) private readonly config: WebAuthHttpConfig,
  ) {}

  @Get('config')
  @RequireCapability('staff.self.push.manage')
  @Header('Cache-Control', 'no-store')
  getConfig(@Req() req: RbacRequest) {
    readOrigin(req, this.config);
    return envelope(this.service.getConfig());
  }

  @Get()
  @RequireCapability('staff.self.push.manage')
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: RbacRequest) {
    readOrigin(req, this.config);
    const { staffId, sessionId } = currentStaffSession(req);
    const items = await this.service.list(proof(req), staffId, sessionId).catch(authFailure);
    return envelope({ items });
  }

  @Post()
  @RequireCapability('staff.self.push.manage')
  @Header('Cache-Control', 'no-store')
  async register(@Req() req: RbacRequest, @Res({ passthrough: true }) res: ServerResponse) {
    mutation(req, this.config);
    const input = parseRegisterBody(req.body);
    const { staffId, sessionId } = currentStaffSession(req);
    const result = await this.service.register(proof(req), staffId, input, sessionId).catch(authFailure);
    res.statusCode = result.created ? 201 : 200;
    return envelope(result.subscription);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireCapability('staff.self.push.manage')
  @Header('Cache-Control', 'no-store')
  async revoke(@Req() req: RbacRequest, @Param('id') id: string): Promise<void> {
    deleteMutation(req, this.config);
    if (req.body !== undefined) {
      bodyFields(req.body, []);
    }
    const { staffId } = currentStaffSession(req);
    await this.service.revoke(proof(req), staffId, parseSubscriptionId(id)).catch(authFailure);
  }

  @Post(':id/test')
  @HttpCode(202)
  @RequireCapability('staff.self.push.manage')
  @Header('Cache-Control', 'no-store')
  async sendTest(@Req() req: RbacRequest, @Param('id') id: string) {
    mutation(req, this.config);
    if (req.body !== undefined) {
      bodyFields(req.body, []);
    }
    const { staffId } = currentStaffSession(req);
    const result = await this.service.enqueueTest(proof(req), staffId, parseSubscriptionId(id)).catch(authFailure);
    return envelope(result);
  }
}
