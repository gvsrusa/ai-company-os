import { sql, type Transaction } from 'kysely';
import type { DB as Schema } from './schema.js';

export type UndecidedCorrection = {
  knowledge_id: string;
  company_id: string;
  title: string;
  kind: 'superseded' | 'invalidated';
  head_id: string | null;
  head_invalidated: boolean;
  corrected_at: Date;
  since: Date;
  outstanding: number;
  /** The projects of the acceptances still waiting (one: the item belongs to that project). */
  projects: string[];
  /** ADR-0186: the reviewers named on the acceptances still waiting (receipt `reviewer_id`). */
  reviewers: string[];
};

/**
 * ADR-0181: corrected knowledge versions with accepted work nobody has reviewed for the current
 * correction, as the reader (RLS) may see them. The same rows as "Accepted work to revisit"
 * (ADR-0173, `KnowledgeReceiptsService.acceptedWork`) and the same decision key (ADR-0176,
 * `reviewFor`), read for every version at once:
 *
 * - a superseded version counts only when every step of its successor lineage is readable and the
 *   last one is the head (no further successor); an invalidated one when the version is readable
 *   and its invalidation has a time;
 * - an acceptance counts when its own `reviewed_run_id` has a committed receipt of the version for
 *   the same task and it predates the correction (the direct successor's write, or the
 *   invalidation): another run, or a run whose search predates receipts, never matches;
 * - and no decision exists for (version, acceptance, lineage head or the version, head
 *   invalidated), so a decision by anyone removes it and a later correction reopens it.
 *
 * Visibility is applied before anything is counted. `projectId` narrows the acceptances (and so the
 * count) to one project's tasks; `knowledgeIds` to some versions; ADR-0186: `reviewerId` to the
 * acceptances that reviewer is named on (the "Accepted work reopened" push).
 */
export async function undecidedCorrections(
  trx: Transaction<Schema>,
  tenantId: string,
  f: {
    knowledgeId?: string;
    knowledgeIds?: string[];
    companyId?: string;
    projectId?: string;
    reviewerId?: string;
  },
): Promise<UndecidedCorrection[]> {
  const t = tenantId;
  if (f.knowledgeIds && f.knowledgeIds.length === 0) return [];
  const { rows } = await sql<UndecidedCorrection>`
    WITH RECURSIVE cand AS (
      SELECT k.id, k.company_id, k.title, k.status, k.superseded_by, k.invalidated_at
        FROM knowledge_items k
       WHERE k.tenant_id = ${t}::uuid AND k.status IN ('superseded', 'invalidated')
         ${f.knowledgeId ? sql`AND k.id = ${f.knowledgeId}::uuid` : sql``}
         ${f.knowledgeIds ? sql`AND k.id = ANY(${f.knowledgeIds}::uuid[])` : sql``}
         ${f.companyId ? sql`AND k.company_id = ${f.companyId}::uuid` : sql``}
         AND EXISTS (SELECT 1 FROM knowledge_receipts r
                      WHERE r.tenant_id = k.tenant_id AND r.knowledge_item_id = k.id)
    ),
    walk AS (
      SELECT c.id AS start_id, c.superseded_by AS cur_id, 1 AS depth
        FROM cand c WHERE c.status = 'superseded'
      UNION ALL
      SELECT w.start_id, k.superseded_by, w.depth + 1
        FROM walk w
        JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = w.cur_id
       WHERE k.superseded_by IS NOT NULL AND w.depth < 10000
    ),
    lineage AS (
      SELECT w.start_id,
             bool_and(k.id IS NOT NULL) AS all_visible,
             (array_agg(k.id ORDER BY w.depth))[1] AS successor_id,
             (array_agg(k.created_at ORDER BY w.depth))[1] AS successor_at,
             (array_agg(k.id ORDER BY w.depth DESC))[1] AS head_id,
             (array_agg(k.status ORDER BY w.depth DESC))[1] AS head_status,
             (array_agg(k.created_at ORDER BY w.depth DESC))[1] AS head_at,
             (array_agg(k.invalidated_at ORDER BY w.depth DESC))[1] AS head_invalidated_at
        FROM walk w
        LEFT JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = w.cur_id
       GROUP BY w.start_id
    ),
    keyed AS (
      SELECT c.id, c.company_id, c.title,
             CASE WHEN c.status = 'invalidated' THEN 'invalidated' ELSE 'superseded' END AS kind,
             CASE WHEN c.status = 'invalidated' THEN NULL ELSE l.head_id END AS head_id,
             c.status = 'superseded' AND l.head_status = 'invalidated' AS head_invalidated,
             CASE WHEN c.status = 'invalidated' THEN c.invalidated_at ELSE l.successor_at END
               AS corrected_at,
             CASE WHEN c.status = 'invalidated' THEN c.invalidated_at
                  WHEN l.head_status = 'invalidated' THEN coalesce(l.head_invalidated_at, l.head_at)
                  ELSE l.head_at END AS since
        FROM cand c
        LEFT JOIN lineage l ON l.start_id = c.id
       WHERE (c.status = 'invalidated' AND c.invalidated_at IS NOT NULL)
          OR (c.status = 'superseded' AND l.all_visible AND l.successor_id IS NOT NULL
              AND l.head_status <> 'superseded')
    ),
    waiting AS (
      SELECT DISTINCT kk.id AS knowledge_id, a.transition_id, ta.project_id, a.reviewer_id
        FROM keyed kk
        JOIN knowledge_receipts r ON r.tenant_id = ${t}::uuid AND r.knowledge_item_id = kk.id
        JOIN agent_runs ar ON ar.tenant_id = r.tenant_id AND ar.id = r.run_id
        JOIN task_acceptance_receipts a
          ON a.tenant_id = r.tenant_id AND a.task_id = ar.task_id AND a.reviewed_run_id = r.run_id
        JOIN tasks ta ON ta.tenant_id = a.tenant_id AND ta.id = a.task_id
       WHERE a.created_at < kk.corrected_at
         ${f.projectId ? sql`AND ta.project_id = ${f.projectId}::uuid` : sql``}
         ${f.reviewerId ? sql`AND a.reviewer_id = ${f.reviewerId}::uuid` : sql``}
         AND NOT EXISTS (
           SELECT 1 FROM knowledge_acceptance_reviews rv
            WHERE rv.tenant_id = ${t}::uuid AND rv.knowledge_item_id = kk.id
              AND rv.transition_id = a.transition_id
              AND coalesce(rv.head_id, rv.knowledge_item_id) = coalesce(kk.head_id, kk.id)
              AND rv.head_invalidated = kk.head_invalidated)
    )
    SELECT kk.id AS knowledge_id, kk.company_id, kk.title, kk.kind, kk.head_id,
           kk.head_invalidated, kk.corrected_at, kk.since,
           count(*)::int AS outstanding,
           array_agg(DISTINCT w.project_id)::text[] AS projects,
           array_agg(DISTINCT w.reviewer_id)::text[] AS reviewers
      FROM keyed kk
      JOIN waiting w ON w.knowledge_id = kk.id
     GROUP BY kk.id, kk.company_id, kk.title, kk.kind, kk.head_id, kk.head_invalidated,
              kk.corrected_at, kk.since`.execute(trx);
  return rows;
}

/**
 * ADR-0186: the episode of an "Accepted work reopened" alert: the corrected version and the
 * correction its decisions bind to (ADR-0176), so a new lineage head, or the head being
 * invalidated, is a new episode. Must match migration 0169's episode pattern.
 */
export const knowledgeReopenedEpisode = (c: {
  knowledge_id: string;
  kind: 'superseded' | 'invalidated';
  head_id: string | null;
  head_invalidated: boolean;
}): string =>
  c.kind === 'invalidated' || !c.head_id
    ? `knowledge_reopened:${c.knowledge_id}:invalidated`
    : `knowledge_reopened:${c.knowledge_id}:${c.head_id}:${c.head_invalidated ? 'invalidated' : 'current'}`;
