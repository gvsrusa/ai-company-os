import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

export interface CatalogSearchHit {
  kind: 'application' | 'interface' | 'operation' | 'data_asset';
  applicationId: string;
  applicationName: string;
  owningProjectId: string;
  owningProjectName: string;
  title: string;
  interfaceId: string | null;
  interfaceVersionId: string | null;
  semanticVersion: string | null;
  method: string | null;
  path: string | null;
  classification: 'public' | 'internal' | 'confidential' | 'restricted' | null;
}

/**
 * Company-scoped discovery over registered applications, interfaces, operations of each
 * interface's latest published version, and data assets. Runs inside the caller's RLS context
 * (an API member, or the run-bound worker for the `catalog_search` tool). LIKE wildcards in the
 * query are matched literally. Callers must state that coverage is "registered only".
 */
export async function searchCatalog(
  trx: Transaction<DB>,
  companyId: string,
  q: string,
  limit = 50,
): Promise<{ items: CatalogSearchHit[]; truncated: boolean }> {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await sql<CatalogSearchHit & { rank: number }>`
    WITH apps AS (
      SELECT a.id, a.name, a.slug, a.description, p.id AS project_id, p.name AS project_name
      FROM applications a JOIN projects p ON p.id = a.owning_project_id
      WHERE a.company_id = ${companyId}
    ),
    latest AS (
      SELECT DISTINCT ON (v.interface_id) v.* FROM interface_versions v
      WHERE v.company_id = ${companyId}
      ORDER BY v.interface_id, v.published_at DESC
    )
    SELECT * FROM (
      SELECT 'application' AS kind, a.id AS "applicationId", a.name AS "applicationName",
             a.project_id AS "owningProjectId", a.project_name AS "owningProjectName", a.name AS title,
             NULL::uuid AS "interfaceId", NULL::uuid AS "interfaceVersionId", NULL AS "semanticVersion",
             NULL AS method, NULL AS path, NULL AS classification, 1 AS rank
      FROM apps a WHERE a.name ILIKE ${like} OR a.slug ILIKE ${like} OR a.description ILIKE ${like}
      UNION ALL
      SELECT 'interface', a.id, a.name, a.project_id, a.project_name, i.name,
             i.id, l.id, l.semantic_version, NULL, NULL, i.classification, 2
      FROM interfaces i JOIN apps a ON a.id = i.application_id LEFT JOIN latest l ON l.interface_id = i.id
      WHERE i.name ILIKE ${like} OR i.slug ILIKE ${like} OR i.description ILIKE ${like}
      UNION ALL
      SELECT 'operation', a.id, a.name, a.project_id, a.project_name,
             coalesce(op->>'summary', op->>'operationId', (op->>'method') || ' ' || (op->>'path')),
             i.id, l.id, l.semantic_version, op->>'method', op->>'path', i.classification, 3
      FROM latest l JOIN interfaces i ON i.id = l.interface_id JOIN apps a ON a.id = l.application_id,
           jsonb_array_elements(l.operations) op
      WHERE op->>'path' ILIKE ${like} OR op->>'operationId' ILIKE ${like} OR op->>'summary' ILIKE ${like}
      UNION ALL
      SELECT 'data_asset', a.id, a.name, a.project_id, a.project_name, d.name,
             NULL, NULL, NULL, NULL, NULL, d.classification, 4
      FROM data_assets d JOIN apps a ON a.id = d.owning_application_id
      WHERE d.name ILIKE ${like} OR d.slug ILIKE ${like} OR d.description ILIKE ${like}
    ) hits
    ORDER BY rank, title
    LIMIT ${limit + 1}`.execute(trx);
  const items = rows.rows.slice(0, limit).map(({ rank: _rank, ...hit }) => hit);
  return { items, truncated: rows.rows.length > limit };
}
