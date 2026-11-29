import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { KnowledgeFreshness, KnowledgeKind, KnowledgeProvenance } from './knowledge.js';

/**
 * Work-record kinds the tenant search covers (ADR-0052). `run` and `build` are found only by an
 * exact identifier (run id; build id, full commit SHA or artifact digest), never by title text
 * (ADR-0095). `knowledge` finds current and stale company knowledge by title or full text, under
 * the knowledge store's classification rules (ADR-0100). `requirement` finds a project requirement
 * by its exact key (`REQ-n`, in every project of the tenant), its id, or its statement text; only
 * an exact key or id finds a superseded one (ADR-0105).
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
  'knowledge',
  'requirement',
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

/**
 * Which exact identifier a result was found by (ADR-0095); null for a title match. `key`: a
 * requirement's project-local key (`REQ-n`, ADR-0105).
 */
export const SearchIdentifier = z
  .enum(['id', 'revision', 'digest', 'key'])
  .meta({ id: 'SearchIdentifier' });
export type SearchIdentifier = z.infer<typeof SearchIdentifier>;

/**
 * What a knowledge result is and how far to trust it (ADR-0100): its kind, where it came from and
 * how fresh it is. Only current and stale items are ever returned; a stale one must be labelled.
 */
export const SearchKnowledge = z
  .object({
    kind: KnowledgeKind,
    provenance: KnowledgeProvenance,
    freshness: KnowledgeFreshness,
  })
  .strict()
  .meta({ id: 'SearchKnowledge' });
export type SearchKnowledge = z.infer<typeof SearchKnowledge>;

/**
 * What a requirement result is (ADR-0105): its project-local key, which two projects can share
 * (the context names the project), and its lifecycle. A superseded one must be labelled.
 */
export const SearchRequirement = z
  .object({
    key: z.string().regex(/^REQ-[1-9][0-9]*$/),
    status: z.enum(['draft', 'agreed', 'superseded']),
  })
  .strict()
  .meta({ id: 'SearchRequirement' });
export type SearchRequirement = z.infer<typeof SearchRequirement>;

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
    /** Set for a `knowledge` result only; null for every other kind. */
    knowledge: SearchKnowledge.nullable(),
    /** Set for a `requirement` result only (its title is the statement); null otherwise. */
    requirement: SearchRequirement.nullable(),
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
