import { Controller, Get, Header, Param, Res, ServiceUnavailableException } from '@nestjs/common';
import type { ServerResponse } from 'node:http';
import { problemHttpException } from '../runtime/problem.filter.js';

const WARRANTY_TOKEN_RE = /^[A-Za-z0-9_-]{43,64}$/;

/**
 * Public warranty card skeleton (§5.2, D117).
 *
 * Mounted outside `RequestIntakeController` so invalid tokens map to `400 INVALID_INPUT`
 * via the global `ProblemFilter` and valid tokens return `503 NOT_READY` until P13.
 */
@Controller('api/v1/public/warranty-cards')
export class PublicWarrantyCardController {
  @Get(':token')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @Header('X-Robots-Tag', 'noindex, nofollow, noarchive')
  getWarrantyCard(@Param('token') token: string, @Res({ passthrough: true }) res: ServerResponse): never {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (!WARRANTY_TOKEN_RE.test(token)) {
      throw problemHttpException(400, 'INVALID_INPUT');
    }
    throw new ServiceUnavailableException();
  }
}
