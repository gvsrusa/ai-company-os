import type { z } from 'zod';
import { DomainError } from '@aicos/domain';
import { parse } from '../common/validation.js';

/** Validates an action's target, reporting errors under `target.`. */
export function parseTarget<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  try {
    return parse(schema, raw);
  } catch (e) {
    if (e instanceof DomainError && Array.isArray(e.extra.errors))
      throw new DomainError('validation_failed', e.detail, {
        errors: (e.extra.errors as { path: string; message: string }[]).map((x) => ({
          path: x.path === '(body)' ? 'target' : `target.${x.path}`,
          message: x.message,
        })),
      });
    throw e;
  }
}
