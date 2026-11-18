import { randomUUID } from 'node:crypto';
import type { NextFunction, Response } from 'express';
import { isUuid } from '@aicos/domain';
import type { AppRequest } from './request-context.js';

/** Accepts a caller-provided UUID X-Request-Id or generates one; echoes it on the response. */
export function correlationMiddleware(req: AppRequest, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  req.correlationId = incoming && isUuid(incoming) ? incoming.toLowerCase() : randomUUID();
  res.setHeader('X-Request-Id', req.correlationId);
  next();
}
