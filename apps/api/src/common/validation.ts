import type { z } from 'zod';
import { DomainError, isUuid } from '@aicos/domain';

/** Runtime validation at the trust boundary; never trust compile-time types alone (SAD §8.3). */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new DomainError('validation_failed', 'Request validation failed', {
    errors: r.error.issues.map((i) => ({ path: i.path.join('.') || '(body)', message: i.message })),
  });
}

export function uuidParam(name: string, value: string | undefined): string {
  if (!value || !isUuid(value)) {
    throw new DomainError('validation_failed', `${name} must be a UUID`, {
      errors: [{ path: name, message: 'must be a UUID' }],
    });
  }
  return value.toLowerCase();
}
