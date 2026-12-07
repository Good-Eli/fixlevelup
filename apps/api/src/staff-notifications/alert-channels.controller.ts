import { Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { bodyFields, envelope } from '../auth/http.js';
import { WEB_AUTH_HTTP_CONFIG } from '../auth/web-auth.controller.js';
import type { WebAuthHttpConfig } from '../auth/web-auth.controller.js';
import { StaffWebAuthGuard } from '../authz/authorization.guard.js';
import { authFailure, deleteMutation, mutation, proof, readOrigin, uuid } from '../authz/rbac-http.js';
import type { RbacRequest } from '../authz/rbac-http.js';
import { RequireCapability } from '../authz/require-capability.decorator.js';
import { problemHttpException } from '../runtime/problem.filter.js';
import { StaffAlertChannelsService } from './alert-channels.service.js';
import type { StaffAlertProvider } from './ports.js';

function parseProvider(raw: string): StaffAlertProvider {
  const upper = raw.toUpperCase();
  if (upper !== 'MAX' && upper !== 'VK') {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  return upper;
}

function parsePatchBody(body: unknown): boolean {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  const obj = body as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'enabled' || typeof obj['enabled'] !== 'boolean') {
    throw problemHttpException(400, 'INVALID_INPUT');
  }
  return obj['enabled'];
}

@Controller('api/v1/staff/alert-channels')
@UseGuards(StaffWebAuthGuard)
export class StaffAlertChannelsController {
  constructor(
    @Inject(StaffAlertChannelsService) private readonly service: StaffAlertChannelsService,
    @Inject(WEB_AUTH_HTTP_CONFIG) private readonly config: WebAuthHttpConfig,
  ) {}

  @Get()
  @RequireCapability('staff.self.alertchannels.manage')
  @Header('Cache-Control', 'no-store')
  async list(@Req() req: RbacRequest) {
    readOrigin(req, this.config);
    const staffId = uuid(req.principal?.staffId);
    const items = await this.service.list(proof(req), staffId).catch(authFailure);
    return envelope({ items });
  }

  @Post(':provider/link-tokens')
  @HttpCode(201)
  @RequireCapability('staff.self.alertchannels.manage')
  @Header('Cache-Control', 'no-store')
  async issueLinkToken(@Req() req: RbacRequest, @Param('provider') provider: string) {
    mutation(req, this.config);
    if (req.body !== undefined) {
      bodyFields(req.body, []);
    }
    const staffId = uuid(req.principal?.staffId);
    const token = await this.service.issueLinkToken(proof(req), staffId, parseProvider(provider)).catch(authFailure);
    return envelope(token);
  }

  @Patch(':provider')
  @HttpCode(200)
  @RequireCapability('staff.self.alertchannels.manage')
  @Header('Cache-Control', 'no-store')
  async patch(@Req() req: RbacRequest, @Param('provider') provider: string) {
    mutation(req, this.config);
    const enabled = parsePatchBody(req.body);
    const staffId = uuid(req.principal?.staffId);
    const status = await this.service.setEnabled(proof(req), staffId, parseProvider(provider), enabled).catch(authFailure);
    return envelope(status);
  }

  @Delete(':provider')
  @HttpCode(204)
  @RequireCapability('staff.self.alertchannels.manage')
  @Header('Cache-Control', 'no-store')
  async remove(@Req() req: RbacRequest, @Param('provider') provider: string): Promise<void> {
    deleteMutation(req, this.config);
    if (req.body !== undefined) {
      bodyFields(req.body, []);
    }
    const staffId = uuid(req.principal?.staffId);
    await this.service.unlink(proof(req), staffId, parseProvider(provider)).catch(authFailure);
  }
}
