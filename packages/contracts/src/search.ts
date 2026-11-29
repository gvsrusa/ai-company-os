import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Work-record kinds the tenant search covers (ADR-0052). `run` and `build` are found only by an
 * exact identifier (run id; build id, full commit SHA or artifact digest), never by title text
 * (ADR-0095).
 */
export const SEARCH_KINDS = [
  'company',
  'project',
  'objective',
  'task',
  'application',
  'interface',
  'approval',
  'deployment',
  'run',
  'build',
] as const;
export const SearchKind = z.enum(SEARCH_KINDS).meta({ id: 'SearchKind' });
export type SearchKind = z.infer<typeof SearchKind>;

/** Largest page the search returns; with no `kind`, each kind is capped lower (ADR-0052). */
export const SEARCH_LIMIT_MAX = 25;

export const SearchQuery = z
  .object({
    /**
     * Text to find in names and titles, or one exact identifier: a record id, a full 40-character
     * commit SHA or an artifact digest (`sha256:<64 hex>`), case-insensitive (ADR-0095).
     */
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
    /** The repository of a build (ADR-0095): two builds of one commit can differ only here. */
    repositoryId: Uuid.nullable(),
    repositoryName: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'SearchContext' });

/** Which exact identifier a result was found by (ADR-0095); null for a title match. */
export const SearchIdentifier = z
  .enum(['id', 'revision', 'digest'])
  .meta({ id: 'SearchIdentifier' });
export type SearchIdentifier = z.infer<typeof SearchIdentifier>;

export const SearchResult = z
  .object({
    kind: SearchKind,
    /** The record's id; each kind's page is addressed by it. */
    id: Uuid,
    title: z.string(),
    /** `exact` = the whole title or an identifier, `prefix` = title starts with q, else `contains`. */
    match: z.enum(['exact', 'prefix', 'contains']),
    /** Set when q was this record's id, commit SHA or artifact digest; these rank first. */
    identifier: SearchIdentifier.nullable(),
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
