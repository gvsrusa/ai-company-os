/** Relevance tiers for the tenant search (ADR-0052): lower is better. */
export const MATCH_TIERS = ['exact', 'prefix', 'contains'] as const;
export type MatchTier = (typeof MATCH_TIERS)[number];

/**
 * How `title` matches `q`, case-insensitively: the whole title, its start, anywhere, or not at
 * all. The SQL search computes the same tiers with `lower(title) = lower(q)` and `ILIKE`; this is
 * the version used where a title exists only in code (approval titles).
 */
export function matchTier(title: string, q: string): MatchTier | null {
  const t = title.toLowerCase();
  const n = q.toLowerCase();
  if (t === n) return 'exact';
  if (t.startsWith(n)) return 'prefix';
  if (t.includes(n)) return 'contains';
  return null;
}

export interface Ranked {
  id: string;
  match: MatchTier;
  updatedAt: Date;
}

/** Order: better tier first, then most recently changed, then id (stable across calls). */
export function byRelevance(a: Ranked, b: Ranked): number {
  return (
    MATCH_TIERS.indexOf(a.match) - MATCH_TIERS.indexOf(b.match) ||
    b.updatedAt.getTime() - a.updatedAt.getTime() ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/** Escapes LIKE metacharacters so user text matches literally (`ESCAPE '\'`). */
export function likeEscape(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}
