import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Catch, HttpException } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { SafeLogger } from './safe-logger.js';

export const PROBLEM_CODE_ALLOWLIST = Object.freeze([
  'INVALID_CREDENTIALS',
  'RATE_LIMITED',
  'PASSWORD_CHANGE_REQUIRED',
  'PUSH_SUBSCRIPTION_LIMIT',
  'LOGIN_TAKEN',
  'TARGET_INACTIVE',
  'ADMIN_TARGET_FORBIDDEN',
  'INVALID_INPUT',
] as const);

export type ProblemCode = (typeof PROBLEM_CODE_ALLOWLIST)[number];

const PROBLEM_CODE_SET = new Set<string>(PROBLEM_CODE_ALLOWLIST);
const PROBLEM_CODE_SYMBOL = Symbol('fixlevelup:problem-code');

type CodedHttpException = HttpException & { [PROBLEM_CODE_SYMBOL]?: ProblemCode };

/** Attach a closed allowlisted problem code without ever exposing raw exception messages. */
export function problemHttpException(status: number, code: ProblemCode): HttpException {
  const exception = new HttpException(code, status) as CodedHttpException;
  exception[PROBLEM_CODE_SYMBOL] = code;
  return exception;
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: SafeLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    if (response.headersSent || response.destroyed) { return; }
    const proposedStatus = exception instanceof HttpException ? exception.getStatus() : 500;
    const status = proposedStatus >= 400 && proposedStatus <= 599 ? proposedStatus : 500;
    const explicitCode = exception instanceof HttpException
      ? (exception as CodedHttpException)[PROBLEM_CODE_SYMBOL]
      : undefined;
    const code = status >= 400 && status < 500 && explicitCode !== undefined && PROBLEM_CODE_SET.has(explicitCode)
      ? explicitCode
      : status === 503 ? 'NOT_READY' : status === 404 ? 'NOT_FOUND' : status === 500 ? 'INTERNAL_ERROR' : 'REQUEST_REJECTED';
    if (status >= 500 && status !== 503) {
      this.logger.event('request_failed');
    }
    response.statusCode = status;
    response.setHeader('Content-Type', 'application/problem+json');
    response.setHeader('Cache-Control', 'no-store');
    response.end(JSON.stringify({
      type: 'about:blank',
      title: code,
      status,
      code,
      requestId: randomUUID(),
    }));
  }
}
