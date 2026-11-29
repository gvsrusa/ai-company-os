import type { SearchIdentifier } from '@aicos/contracts';
import { isUuid } from '@aicos/domain';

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
  /** Found by an exact identifier (id, commit SHA, artifact digest; ADR-0095). */
  identified?: boolean;
  updatedAt: Date;
}

/**
 * Order: identifier matches first, then better tier, then most recently changed, then id (stable
 * across calls).
 */
export function byRelevance(a: Ranked, b: Ranked): number {
  return (
    Number(b.identified ?? false) - Number(a.identified ?? false) ||
    MATCH_TIERS.indexOf(a.match) - MATCH_TIERS.indexOf(b.match) ||
    b.updatedAt.getTime() - a.updatedAt.getTime() ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/** Escapes LIKE metacharacters so user text matches literally (`ESCAPE '\'`). */
export function likeEscape(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** A pasted identifier: a record id, a full commit SHA or an artifact digest (ADR-0095). */
export type Identifier = { type: SearchIdentifier; value: string };

export function identifierOf(q: string): Identifier | null {
  const v = q.toLowerCase();
  if (isUuid(v)) return { type: 'id', value: v };
  if (/^[0-9a-f]{40}$/.test(v)) return { type: 'revision', value: v };
  if (/^sha256:[0-9a-f]{64}$/.test(v)) return { type: 'digest', value: v };
  return null;
}

/** The sequence number of a requirement key (`REQ-12`, case-insensitive; ADR-0105), else null. */
export function requirementSeq(q: string): number | null {
  const m = /^req-([1-9][0-9]{0,8})$/i.exec(q);
  return m ? Number(m[1]) : null;
}

/** Largest pull request number a reference may name (`pull_requests.number` is an integer). */
const PR_NUMBER_MAX = 2_147_483_647;
const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const REPO = '[A-Za-z0-9._-]{1,100}';
const NUMBER = '[1-9][0-9]{0,9}';
const PR_URL = new RegExp(
  `^https://(?:www\\.)?github\\.com/(${OWNER})/(${REPO})/pull/(${NUMBER})(?:/(?:files|commits|checks))?/?(?:[?#].*)?$`,
  'i',
);
const PR_REFERENCE = new RegExp(`^(${OWNER})/(${REPO})#(${NUMBER})$`);
const PR_NUMBER = new RegExp(`^#(${NUMBER})$`);

/**
 * A pasted pull request reference (ADR-0115): its GitHub URL (a tab of it, a query or a
 * fragment is ignored), `owner/repo#n`, or a bare `#n` that names no repository. Anything else,
 * including other URLs and malformed ones, is null and stays title text. Owner and repository are
 * lowercased: GitHub names are case-insensitive. `value` is the normalized form a cursor binds to.
 */
export type PullRequestRef =
  | { via: 'url' | 'reference'; owner: string; repo: string; number: number; value: string }
  | { via: 'number'; owner: null; repo: null; number: number; value: string };

export function pullRequestRefOf(q: string): PullRequestRef | null {
  const url = PR_URL.exec(q);
  const named = url ?? PR_REFERENCE.exec(q);
  if (named) {
    const number = Number(named[3]);
    if (number > PR_NUMBER_MAX) return null;
    const owner = (named[1] ?? '').toLowerCase();
    const repo = (named[2] ?? '').toLowerCase();
    if (repo === '.' || repo === '..') return null;
    return {
      via: url ? 'url' : 'reference',
      owner,
      repo,
      number,
      value: `${owner}/${repo}#${number}`,
    };
  }
  const bare = PR_NUMBER.exec(q);
  if (!bare) return null;
  const number = Number(bare[1]);
  if (number > PR_NUMBER_MAX) return null;
  return { via: 'number', owner: null, repo: null, number, value: `#${number}` };
}
