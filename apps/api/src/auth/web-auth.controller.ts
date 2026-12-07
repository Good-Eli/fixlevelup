import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BadRequestException, Controller, Delete, ForbiddenException, Get, Header, HttpCode,
  HttpException, Inject, InternalServerErrorException, NotFoundException, Param, Post, Req, Res,
  UnauthorizedException,
} from '@nestjs/common';
import { problemHttpException } from '../runtime/problem.filter.js';
import { WebAuthError } from './web-auth.service.js';
import type { LoginOptions, StaffSessionSummary, WebRole, WebSessionChannel } from './web-auth.service.js';

/** Bind these explicit tokens in the consuming module; this controller does not register providers.
 * origin is the exact browser Origin (scheme, host and optional non-default port), with no path.
 * csrfSecret must be a separately generated, stable secret of at least 32 UTF-8 bytes.
 * Deploy over HTTPS on the cookie's host; the __Host- cookie is Secure, host-only and Path=/.
 * The host must enforce a size-limited, strict JSON parser and must not enable untrusted CORS.
 */
export const WEB_AUTH_SERVICE = Symbol('WEB_AUTH_SERVICE');
export const WEB_AUTH_HTTP_CONFIG = Symbol('WEB_AUTH_HTTP_CONFIG');
export interface WebAuthHttpConfig { origin: string; csrfSecret: string }
export interface WebAuthIdentity {
  sessionId?: string;
  staffId: string;
  role: WebRole;
  channel?: WebSessionChannel;
  authVersion: number;
  mustChangePassword?: boolean;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}
export interface WebAuthCredential extends WebAuthIdentity { token: string }
export interface WebAuthServiceApi {
  login(login: string, password: string, source: string, options?: LoginOptions): Promise<WebAuthCredential>;
  authenticate(token: string): Promise<WebAuthIdentity>;
  renew(token: string): Promise<WebAuthCredential>;
  logout(token: string): Promise<void>;
  changePassword(token: string, currentPassword: string, newPassword: string, source: string, expectedVersion: number): Promise<number>;
  listSessions?(token: string): Promise<readonly StaffSessionSummary[]>;
  revokeSession?(token: string, targetSessionId: string): Promise<{ readonly revokedCurrent: boolean }>;
}

type Request = IncomingMessage & { body?: unknown };
const cookieName = '__Host-fixlevelup_session';
const csrfHeader = 'x-csrf-token';
const PWA_COOKIE_MAX_AGE = 2592000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Reject duplicate security-sensitive headers instead of relying on Node's header merging. */
function header(req: Request, name: string): string | undefined {
  let value: string | undefined;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === name) {
      if (value !== undefined) { throw new BadRequestException(); }
      value = req.rawHeaders[i + 1];
    }
  }
  return value;
}
function bodyFields(body: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, string> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) { throw new BadRequestException(); }
  const obj = body as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) { throw new BadRequestException(); }
    const val = obj[key];
    if (typeof val !== 'string' || val.length > 1024) { throw new BadRequestException(); }
  }
  for (const key of required) {
    if (!Object.hasOwn(obj, key)) { throw new BadRequestException(); }
  }
  return obj as Record<string, string>;
}
function field(fields: Record<string, string>, name: string): string {
  const value = fields[name];
  if (value === undefined) { throw new BadRequestException(); }
  return value;
}
function sessionToken(req: Request): string {
  const cookies = header(req, 'cookie');
  let token: string | undefined;
  for (const part of cookies?.split(';') ?? []) {
    const index = part.indexOf('=');
    if (index < 0 || part.slice(0, index).trim() !== cookieName) { continue; }
    if (token !== undefined) { throw new UnauthorizedException(); }
    token = part.slice(index + 1).trim();
  }
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) { throw new UnauthorizedException(); }
  return token;
}
function etag(version: number): string {
  if (!Number.isSafeInteger(version) || version < 0) { throw new InternalServerErrorException(); }
  return `"auth-v${String(version)}"`;
}
function expectedVersion(req: Request): number {
  const supplied = header(req, 'if-match');
  if (supplied === undefined) { throw new HttpException('Precondition Required', 428); }
  const matched = /^"auth-v(0|[1-9][0-9]*)"$/.exec(supplied);
  if (!matched || !Number.isSafeInteger(Number(matched[1]))) { throw new BadRequestException(); }
  return Number(matched[1]);
}
function envelope<T>(data: T): { data: T; meta: { requestId: string } } {
  return { data, meta: { requestId: randomUUID() } };
}
function identityResult(identity: WebAuthIdentity, csrfToken: string) {
  return envelope({
    ...(identity.sessionId !== undefined ? { sessionId: identity.sessionId } : {}),
    staffId: identity.staffId,
    role: identity.role,
    channel: identity.channel ?? 'CRM',
    authVersion: identity.authVersion,
    mustChangePassword: identity.mustChangePassword ?? false,
    idleExpiresAt: identity.idleExpiresAt,
    absoluteExpiresAt: identity.absoluteExpiresAt,
    csrfToken,
  });
}
function mapError(error: unknown): never {
  if (!(error instanceof WebAuthError)) { throw error; }
  switch (error.code) {
    case 'INVALID_CREDENTIALS': throw problemHttpException(401, 'INVALID_CREDENTIALS');
    case 'UNAUTHORIZED': throw new UnauthorizedException();
    case 'RATE_LIMITED': throw problemHttpException(429, 'RATE_LIMITED');
    case 'PASSWORD_CHANGE_REQUIRED': throw problemHttpException(403, 'PASSWORD_CHANGE_REQUIRED');
    case 'STALE': throw new HttpException('Precondition Failed', 412);
    case 'INVALID_INPUT': throw problemHttpException(400, 'INVALID_INPUT');
    case 'NOT_FOUND': throw new NotFoundException();
    default: throw new InternalServerErrorException();
  }
}

@Controller('api/v1/auth')
export class WebAuthController {
  private readonly origin: string;
  private readonly csrfSecret: string;
  constructor(
    @Inject(WEB_AUTH_SERVICE) private readonly service: WebAuthServiceApi,
    @Inject(WEB_AUTH_HTTP_CONFIG) config: WebAuthHttpConfig,
  ) {
    let parsed: URL;
    try { parsed = new URL(config.origin); } catch { throw new Error('Invalid web auth HTTP configuration'); }
    if (parsed.protocol !== 'https:' || parsed.origin !== config.origin || Buffer.byteLength(config.csrfSecret, 'utf8') < 32) {
      throw new Error('Invalid web auth HTTP configuration');
    }
    this.origin = config.origin;
    this.csrfSecret = config.csrfSecret;
  }
  private csrf(token: string): string {
    return createHmac('sha256', this.csrfSecret).update('web-auth-csrf\0').update(token).digest('base64url');
  }
  private mutation(req: Request, token?: string, allowEmptyContentType = false): void {
    if (header(req, 'origin') !== this.origin) { throw new ForbiddenException(); }
    const contentType = header(req, 'content-type');
    if (contentType === undefined) {
      if (!allowEmptyContentType || req.body !== undefined) { throw new BadRequestException(); }
    } else if (!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(contentType)) {
      throw new BadRequestException();
    }
    const supplied = header(req, csrfHeader);
    const expected = token === undefined ? 'login' : this.csrf(token);
    if (!supplied || !/^[A-Za-z0-9_-]+$/.test(supplied) || supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied, 'utf8'), Buffer.from(expected, 'utf8'))) {
      throw new ForbiddenException();
    }
  }
  private setCookie(res: ServerResponse, token: string, channel: WebSessionChannel = 'CRM'): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { throw new InternalServerErrorException(); }
    const maxAge = channel === 'STAFF_PWA' ? `; Max-Age=${String(PWA_COOKIE_MAX_AGE)}` : '';
    res.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict${maxAge}`);
  }

  @Post('login') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async login(@Req() req: Request, @Res({ passthrough: true }) res: ServerResponse) {
    this.mutation(req);
    const fields = bodyFields(req.body, ['login', 'password'], ['channel', 'deviceLabel']);
    const source = req.socket.remoteAddress;
    if (!source) { throw new BadRequestException(); }
    const hasChannel = Object.hasOwn(fields, 'channel');
    const hasDeviceLabel = Object.hasOwn(fields, 'deviceLabel');
    let options: LoginOptions | undefined;
    if (hasChannel || hasDeviceLabel) {
      const rawChannel = fields['channel'];
      if (rawChannel !== undefined && rawChannel !== 'CRM' && rawChannel !== 'STAFF_PWA') {
        throw problemHttpException(400, 'INVALID_INPUT');
      }
      const rawLabel = fields['deviceLabel'];
      if (rawLabel !== undefined) {
        const trimmed = rawLabel.trim();
        if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(rawLabel) || Array.from(trimmed).length < 1 || Array.from(trimmed).length > 80) {
          throw problemHttpException(400, 'INVALID_INPUT');
        }
      }
      options = {
        ...(rawChannel !== undefined ? { channel: rawChannel } : {}),
        ...(rawLabel !== undefined ? { deviceLabel: rawLabel } : {}),
      };
    }
    try {
      const credential = options === undefined
        ? await this.service.login(field(fields, 'login'), field(fields, 'password'), source)
        : await this.service.login(field(fields, 'login'), field(fields, 'password'), source, options);
      res.setHeader('ETag', etag(credential.authVersion));
      this.setCookie(res, credential.token, credential.channel ?? 'CRM');
      return identityResult(credential, this.csrf(credential.token));
    } catch (error) { return mapError(error); }
  }

  @Get('me') @Header('Cache-Control', 'no-store')
  async me(@Req() req: Request, @Res({ passthrough: true }) res: ServerResponse) {
    const origin = header(req, 'origin');
    if ((origin !== undefined && origin !== this.origin) || header(req, 'x-auth-request') !== '1') { throw new ForbiddenException(); }
    const token = sessionToken(req);
    try {
      const identity = await this.service.authenticate(token);
      res.setHeader('ETag', etag(identity.authVersion));
      return identityResult(identity, this.csrf(token));
    } catch (error) { return mapError(error); }
  }

  @Post('session/renew') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async renew(@Req() req: Request, @Res({ passthrough: true }) res: ServerResponse) {
    const token = sessionToken(req);
    this.mutation(req, token);
    bodyFields(req.body, []);
    try {
      const credential = await this.service.renew(token);
      res.setHeader('ETag', etag(credential.authVersion));
      this.setCookie(res, credential.token, credential.channel ?? 'CRM');
      return identityResult(credential, this.csrf(credential.token));
    } catch (error) { return mapError(error); }
  }

  @Post('logout') @HttpCode(204) @Header('Cache-Control', 'no-store')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: ServerResponse) {
    const token = sessionToken(req);
    this.mutation(req, token);
    bodyFields(req.body, []);
    try {
      await this.service.logout(token);
      res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      return;
    } catch (error) { return mapError(error); }
  }

  @Post('password/change') @HttpCode(200) @Header('Cache-Control', 'no-store')
  async changePassword(@Req() req: Request, @Res({ passthrough: true }) res: ServerResponse) {
    const token = sessionToken(req);
    this.mutation(req, token);
    const fields = bodyFields(req.body, ['currentPassword', 'newPassword']);
    const source = req.socket.remoteAddress;
    if (!source) { throw new BadRequestException(); }
    const version = expectedVersion(req);
    try {
      const authVersion = await this.service.changePassword(token, field(fields, 'currentPassword'), field(fields, 'newPassword'), source, version);
      res.setHeader('ETag', etag(authVersion));
      return envelope({ ok: true, authVersion });
    } catch (error) { return mapError(error); }
  }

  @Get('sessions') @Header('Cache-Control', 'no-store')
  async listSessions(@Req() req: Request) {
    const origin = header(req, 'origin');
    if ((origin !== undefined && origin !== this.origin) || header(req, 'x-auth-request') !== '1') { throw new ForbiddenException(); }
    const token = sessionToken(req);
    if (!this.service.listSessions) { throw new InternalServerErrorException(); }
    try {
      const items = await this.service.listSessions(token);
      return envelope({ items });
    } catch (error) { return mapError(error); }
  }

  @Delete('sessions/:sessionId') @HttpCode(204) @Header('Cache-Control', 'no-store')
  async revokeSession(@Req() req: Request, @Param('sessionId') sessionId: string, @Res({ passthrough: true }) res: ServerResponse) {
    const token = sessionToken(req);
    this.mutation(req, token, true);
    if (req.body !== undefined) { bodyFields(req.body, []); }
    if (!UUID_RE.test(sessionId)) { throw problemHttpException(400, 'INVALID_INPUT'); }
    if (!this.service.revokeSession) { throw new InternalServerErrorException(); }
    try {
      const result = await this.service.revokeSession(token, sessionId);
      if (result.revokedCurrent) {
        res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
      }
      return;
    } catch (error) { return mapError(error); }
  }
}
