import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/** Work-record kinds the tenant search covers (ADR-0052). */
export const SEARCH_KINDS = [
  'company',
  'project',
  'objective',
  'task',
  'application',
  'interface',
  'approval',
  'deployment',
] as const;
export const SearchKind = z.enum(SEARCH_KINDS).meta({ id: 'SearchKind' });
export type SearchKind = z.infer<typeof SearchKind>;

/** Largest page the search returns; with no `kind`, each kind is capped lower (ADR-0052). */
export const SEARCH_LIMIT_MAX = 25;

export const SearchQuery = z
  .object({
    /** Text to find in names and titles, or one record's exact id. */
    q: z.string().trim().min(2).max(200),
    /** Restrict to one kind; required for paging with `cursor`. */
    kind: SearchKind.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .meta({ id: 'SearchQuery' });
export type SearchQuery = z.infer<typeof SearchQuery>;

/** Where a result lives: enough names to tell two records apart and ids to link to it. */
export const SearchContext = z
  .object({
    companyId: Uuid.nullable(),
    companyName: z.string().nullable(),
    projectId: Uuid.nullable(),
    projectName: z.string().nullable(),
    applicationId: Uuid.nullable(),
    applicationName: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchContext' });

export const SearchResult = z
  .object({
    kind: SearchKind,
    /** The record's id; each kind's page is addressed by it. */
    id: Uuid,
    title: z.string(),
    /** `exact` = the whole title or the id, `prefix` = title starts with q, else `contains`. */
    match: z.enum(['exact', 'prefix', 'contains']),
    context: SearchContext,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SearchResult' });
export type SearchResult = z.infer<typeof SearchResult>;

export const SearchPage = z
  .object({ items: z.array(SearchResult), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'SearchPage' });
export type SearchPage = z.infer<typeof SearchPage>;
