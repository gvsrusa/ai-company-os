import { readFileSync } from 'node:fs';
import { CompiledQuery, type Transaction } from 'kysely';
import type { DB } from './schema.js';

const query = readFileSync(new URL('../sql/catalog-search.sql', import.meta.url), 'utf8');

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
  const { rows } = await trx.executeQuery<{ document: string }>(
    CompiledQuery.raw(query, [companyId, q, limit + 1]),
  );
  return {
    items: rows.slice(0, limit).map((row) => JSON.parse(row.document) as CatalogSearchHit),
    truncated: rows.length > limit,
  };
}
