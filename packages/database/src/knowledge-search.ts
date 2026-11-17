import { sql, type Transaction } from 'kysely';
import { knowledgeFreshness } from '@aicos/domain';
import type {
  DB,
  KnowledgeKind,
  KnowledgeScopeType,
  KnowledgeSourceType,
  KnowledgeStatus,
} from './schema.js';

/** Every column except the generated tsvector. */
export const KNOWLEDGE_COLUMNS = [
  'k.id',
  'k.company_id',
  'k.scope_type',
  'k.scope_id',
  'k.kind',
  'k.title',
  'k.body',
  'k.source_type',
  'k.source_uri',
  'k.source_revision',
  'k.captured_at',
  'k.valid_until',
  'k.classification',
  'k.status',
  'k.superseded_by',
  'k.invalidation_reason',
  'k.invalidated_by',
  'k.invalidated_at',
  'k.author_type',
  'k.author_id',
  'k.version',
  'k.created_at',
  'k.updated_at',
] as const;

export interface KnowledgeSearchOptions {
  /** Free text (web-search syntax); without it the newest items come first. */
  q?: string | undefined;
  scopeType?: KnowledgeScopeType | undefined;
  scopeId?: string | undefined;
  kind?: KnowledgeKind | undefined;
  statuses: readonly KnowledgeStatus[];
  /** Restricted items: owners and admins only; never agents. RLS enforces the same. */
  includeRestricted: boolean;
  limit: number;
}

/** Provenance and freshness carried by every retrieved item (KNW-003, KNW-009). */
export function knowledgeProvenance(
  r: {
    source_type: KnowledgeSourceType;
    source_uri: string | null;
    source_revision: string | null;
    captured_at: Date;
    valid_until: Date | null;
    status: KnowledgeStatus;
  },
  now: Date,
) {
  return {
    provenance: {
      sourceType: r.source_type,
      sourceUri: r.source_uri,
      sourceRevision: r.source_revision,
      capturedAt: r.captured_at.toISOString(),
    },
    freshness: knowledgeFreshness(
      { status: r.status, capturedAt: r.captured_at, validUntil: r.valid_until },
      now,
    ),
  };
}

/**
 * Company-scoped knowledge retrieval inside the caller's RLS context (an API member, or the
 * run-bound worker for the `knowledge_search` tool). With `q`, matches are ranked by weighted
 * full-text relevance (title before body), then by capture time.
 */
export async function searchKnowledge(
  trx: Transaction<DB>,
  companyId: string,
  o: KnowledgeSearchOptions,
) {
  const tsq = o.q ? sql`websearch_to_tsquery('english', ${o.q})` : null;
  const rows = await trx
    .selectFrom('knowledge_items as k')
    .select(KNOWLEDGE_COLUMNS)
    .select((tsq ? sql<number>`ts_rank_cd(k.search, ${tsq})` : sql<number>`0::real`).as('rank'))
    .where('k.company_id', '=', companyId)
    .where('k.status', 'in', [...o.statuses])
    .$if(!o.includeRestricted, (b) => b.where('k.classification', '<>', 'restricted'))
    .$if(o.scopeType !== undefined, (b) => b.where('k.scope_type', '=', o.scopeType ?? 'company'))
    .$if(o.scopeId !== undefined, (b) => b.where('k.scope_id', '=', o.scopeId ?? ''))
    .$if(o.kind !== undefined, (b) => b.where('k.kind', '=', o.kind ?? 'fact'))
    .$if(tsq !== null, (b) => b.where(sql<boolean>`k.search @@ ${tsq}`))
    .orderBy('rank', 'desc')
    .orderBy('k.captured_at', 'desc')
    .orderBy('k.id')
    .limit(o.limit + 1)
    .execute();
  return { items: rows.slice(0, o.limit), truncated: rows.length > o.limit };
}
