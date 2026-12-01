import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import type { Logger } from 'pino';
import { DomainError, ERROR_CODES, type ErrorCode } from '@aicos/domain';
import type { Problem } from '@aicos/contracts';
import type { AppRequest } from './request-context.js';

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  412: 'Precondition Failed',
  413: 'Content Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  428: 'Precondition Required',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

const CODE_BY_STATUS: Partial<Record<number, ErrorCode>> = Object.fromEntries(
  Object.entries(ERROR_CODES).map(([code, status]) => [status, code as ErrorCode]),
);

/** Safe, generic details for framework errors; never forward internal messages. */
const SAFE_DETAIL: Record<number, string> = {
  400: 'The request could not be parsed.',
  401: 'Authentication is required.',
  404: 'The requested resource was not found.',
  405: 'Method not allowed for this resource.',
  413: 'The request body is too large.',
  415: 'Content-Type must be application/json.',
  429: 'Too many requests. Retry later.',
};

/** RFC 9457 problem details for every error (SAD §8.3). Unknown errors never leak internals. */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly log: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<AppRequest>();
    const res = ctx.getResponse<Response>();
    const correlationId = req.correlationId;

    let status = 500;
    let code: string = 'internal_error';
    let detail = 'An unexpected error occurred.';
    let errors: Problem['errors'];
    let choices: Problem['choices'];
    const headers: Record<string, string> = {};

    if (exception instanceof DomainError) {
      status = exception.status;
      code = exception.code;
      detail = exception.detail;
      if (Array.isArray(exception.extra.errors))
        errors = exception.extra.errors as Problem['errors'];
      if (typeof exception.extra.etag === 'string') headers.ETag = exception.extra.etag;
      if (Array.isArray(exception.extra.choices))
        choices = exception.extra.choices as Problem['choices'];
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code =
        status === 413
          ? 'payload_too_large'
          : (CODE_BY_STATUS[status] ?? (status >= 500 ? 'internal_error' : 'bad_request'));
      detail =
        SAFE_DETAIL[status] ?? (status >= 500 ? detail : 'The request could not be processed.');
    } else if (isDatabaseUnavailable(exception)) {
      status = 503;
      code = 'not_ready';
      detail = 'The service is temporarily unavailable. Try again shortly.';
      headers['Retry-After'] = '5';
    } else if (isBodyParserError(exception)) {
      status = exception.status;
      code = status === 413 ? 'payload_too_large' : 'validation_failed';
      detail = SAFE_DETAIL[status] ?? 'The request could not be parsed.';
    }

    if (status >= 500) {
      this.log.error({ err: exception, correlationId }, 'unhandled error');
    }

    const body: Problem = {
      type: `urn:aicos:problem:${code}`,
      title: TITLES[status] ?? 'Error',
      status,
      code,
      detail,
      correlationId,
      ...(errors ? { errors } : {}),
      ...(choices ? { choices } : {}),
    };
    res
      .status(status)
      .set({ ...headers, 'Content-Type': 'application/problem+json', 'Cache-Control': 'no-store' })
      .send(JSON.stringify(body));
  }
}

function isBodyParserError(e: unknown): e is { status: number; type: string } {
  return (
    typeof e === 'object' &&
    e !== null &&
    'type' in e &&
    'status' in e &&
    typeof e.status === 'number' &&
    e.status >= 400 &&
    e.status < 500
  );
}

/** Connection-level database failures (server down, restarting, admin shutdown): retryable. */
function isDatabaseUnavailable(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    (code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === '57P01' ||
      code === '57P03' ||
      code.startsWith('08'))
  );
}
