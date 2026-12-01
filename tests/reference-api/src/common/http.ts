import type { Response } from 'express';
import { DomainError } from '@aicos/domain';
import type { StoredResponse } from './idempotency.js';

/** Strong ETag carrying the optimistic-concurrency version (SAD §8.3). */
export const etagFor = (version: number): string => `"${version}"`;

/** Parses If-Match. Missing → 428; anything but a single strong version tag → 412. */
export function expectedVersion(ifMatch: string | undefined): number {
  if (ifMatch === undefined || ifMatch.trim() === '') {
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  }
  const m = /^"([1-9][0-9]{0,9})"$/.exec(ifMatch.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

export function send(res: Response, r: StoredResponse): Record<string, unknown> {
  res.status(r.status);
  if (typeof r.body.version === 'number') res.setHeader('ETag', etagFor(r.body.version));
  res.setHeader('Cache-Control', 'no-store');
  return r.body;
}
