import { z } from 'zod';
import 'zod-openapi';
import { SLUG_PATTERN } from '@aicos/domain';

export const Uuid = z.uuid().meta({ description: 'UUID identifier' });
export const Slug = z
  .string()
  .regex(
    SLUG_PATTERN,
    'must be 3-63 chars: lowercase letters, digits, hyphen; not starting with hyphen',
  )
  .meta({ example: 'alpha-labs' });
export const DisplayName = z.string().trim().min(1).max(200);
export const Timestamp = z.iso.datetime({ offset: true });
export const Version = z.number().int().positive();

export const ListQuery = z
  .object({
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type ListQuery = z.infer<typeof ListQuery>;

export function pageOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), nextCursor: z.string().nullable() }).strict();
}

/** RFC 9457 problem details with stable application code (SAD §8.3). */
export const Problem = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    code: z.string(),
    detail: z.string(),
    correlationId: z.uuid(),
    errors: z.array(z.object({ path: z.string(), message: z.string() }).strict()).optional(),
    /**
     * The records a request could mean, when it matches several (e.g. `artifact_ambiguous`:
     * ArtifactChoice items, ADR-0087). Resend naming one of them.
     */
    choices: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .meta({ id: 'Problem' });
export type Problem = z.infer<typeof Problem>;
