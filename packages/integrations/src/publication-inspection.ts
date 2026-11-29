import { createHash } from 'node:crypto';
import { ProviderError } from './github.js';
import type { BranchCommit, PullRequestInfo } from './repository-service.js';

/**
 * ADR-0167: a read-only look at what a run's publication left on the provider. It applies the
 * comparison rules of verified publication (ADR-0122) without any of its writes: the expected
 * tree is computed here from the pinned base commit's tree (read) and the run's verified files
 * (git object hashing), never by asking the provider to build one, and nothing is pushed, opened
 * or retried. A missing branch, an incomplete or failed provider answer leaves the effect
 * unresolved; only an exact match of parent, tree, pull request head and target is `verified`.
 */

/** One entry of a recursive tree listing (git modes as the provider reports them). */
export interface TreeEntry {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
}

/** A commit's root tree and its recursive listing; `truncated` when the provider cut it short. */
export interface CommitTree {
  treeSha: string;
  entries: TreeEntry[];
  truncated: boolean;
}

/** The reads an inspection needs. Every method is a provider read (GET). */
export interface PublicationReader {
  getBranchCommit(owner: string, name: string, branch: string): Promise<BranchCommit | null>;
  listBranchPullRequests(owner: string, name: string, branch: string): Promise<PullRequestInfo[]>;
  readCommitTree(owner: string, name: string, commitSha: string): Promise<CommitTree>;
}

export function isPublicationReader(s: unknown): s is PublicationReader {
  const r = s as Partial<Record<keyof PublicationReader, unknown>> | null;
  return (
    typeof r?.getBranchCommit === 'function' &&
    typeof r.listBranchPullRequests === 'function' &&
    typeof r.readCommitTree === 'function'
  );
}

/** Why a pull request is not the run's verified publication (ADR-0122), most telling first. */
export type PullRequestProblem =
  | 'pull_request_closed'
  | 'pull_request_retargeted'
  | 'pull_request_head_moved'
  | 'pull_request_other_repository';

const RANK: PullRequestProblem[] = [
  'pull_request_closed',
  'pull_request_retargeted',
  'pull_request_head_moved',
  'pull_request_other_repository',
];

/**
 * ADR-0122: the pull request is the run's publication only when it is in the run's own
 * repository, for its branch, at the verified commit, against the destination, and not closed.
 * The one rule shared by publication (apps/worker publication.ts) and inspection.
 */
export function pullRequestProblem(
  p: PullRequestInfo,
  owner: string,
  name: string,
  commitSha: string,
  baseBranch: string,
): PullRequestProblem | null {
  const full = `${owner}/${name}`.toLowerCase();
  const url = `https://github.com/${owner}/${name}/pull/${p.number}`.toLowerCase();
  if (
    (p.headRepository !== undefined && p.headRepository.toLowerCase() !== full) ||
    p.url.toLowerCase() !== url
  )
    return 'pull_request_other_repository';
  if (p.state === 'closed') return 'pull_request_closed';
  if (p.baseBranch !== baseBranch) return 'pull_request_retargeted';
  if (p.headSha !== commitSha) return 'pull_request_head_moved';
  return null;
}

/** The git blob id of UTF-8 content (`git hash-object`). */
export function gitBlobSha(content: string | Uint8Array): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  return createHash('sha1')
    .update(Buffer.from(`blob ${bytes.byteLength}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

const SHA = /^[0-9a-f]{40}$/;
const MODES = new Set(['100644', '100755', '120000', '160000', '040000', '40000']);

interface Child {
  mode: string;
  type: TreeEntry['type'];
  sha: string;
}

/** Git's entry order: names compared bytewise, a tree's name as if it ended in "/". */
function gitOrder(a: [string, Child], b: [string, Child]): number {
  const k = (e: [string, Child]) => Buffer.from(e[1].type === 'tree' ? `${e[0]}/` : e[0], 'utf8');
  return Buffer.compare(k(a), k(b));
}

function treeSha(children: Map<string, Child>): string {
  const parts: Buffer[] = [];
  for (const [n, c] of [...children].sort(gitOrder)) {
    const mode = c.type === 'tree' ? '40000' : c.mode;
    parts.push(Buffer.from(`${mode} ${n}\0`, 'utf8'), Buffer.from(c.sha, 'hex'));
  }
  const body = Buffer.concat(parts);
  return createHash('sha1')
    .update(Buffer.from(`tree ${body.byteLength}\0`, 'utf8'))
    .update(body)
    .digest('hex');
}

/**
 * The root tree id of `base` with each change written as a regular file (mode 100644, as
 * publication writes it) or, for `content: null` (ADR-0164), the path removed (a directory left
 * empty goes too, as git keeps no empty trees), computed locally. Null when it cannot be
 * predicted: a truncated or malformed listing, or a change whose path runs through a file or
 * replaces a directory.
 */
export function treeWithChangesSha(
  base: CommitTree,
  changes: readonly { path: string; content: string | null }[],
): string | null {
  if (base.truncated || !SHA.test(base.treeSha)) return null;
  const dirs = new Map<string, Map<string, Child>>([['', new Map()]]);
  const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const listed = new Map<string, Child>();
  for (const e of base.entries) {
    if (!SHA.test(e.sha) || !MODES.has(e.mode) || !e.path || e.path.split('/').includes(''))
      return null;
    listed.set(e.path, { mode: e.mode, type: e.type, sha: e.sha });
    if (e.type === 'tree') dirs.set(e.path, dirs.get(e.path) ?? new Map());
  }
  for (const [path, c] of listed) {
    const parent = dirs.get(dirOf(path));
    if (!parent) return null; // a listed entry whose directory is not listed
    parent.set(nameOf(path), c);
  }
  // A clean listing reproduces the base tree exactly; anything else is not predictable.
  if (treeSha(dirs.get('') ?? new Map()) !== base.treeSha) return null;
  const dirty = new Set<string>(['']);
  for (const ch of changes) {
    const segs = ch.path.split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..')) return null;
    let dir = '';
    for (const seg of segs.slice(0, -1)) {
      const sub = dir ? `${dir}/${seg}` : seg;
      const existing = dirs.get(dir)?.get(seg);
      if (existing && existing.type !== 'tree') return null;
      if (!dirs.has(sub) || !existing) {
        dirs.set(sub, new Map());
        dirs.get(dir)?.set(seg, { mode: '040000', type: 'tree', sha: '' });
      }
      dirty.add(sub);
      dir = sub;
    }
    const leaf = dirs.get(dir);
    const file = segs[segs.length - 1] ?? '';
    const current = leaf?.get(file);
    if (!leaf || current?.type === 'tree') return null;
    if (ch.content === null) leaf.delete(file);
    else leaf.set(file, { mode: '100644', type: 'blob', sha: gitBlobSha(ch.content) });
  }
  // Deepest first, so a directory's subtrees have their new ids before it is hashed.
  const depth = (d: string) => (d === '' ? 0 : d.split('/').length);
  const order = [...dirty].sort((a, b) => depth(b) - depth(a));
  let root = '';
  for (const d of order) {
    const children = dirs.get(d) ?? new Map<string, Child>();
    const sha = treeSha(children);
    if (d === '') root = sha;
    else {
      const parent = dirs.get(dirOf(d));
      const entry = parent?.get(nameOf(d));
      if (!parent || !entry) return null;
      if (children.size === 0) parent.delete(nameOf(d));
      else parent.set(nameOf(d), { ...entry, sha });
    }
  }
  return root;
}

export const PUBLICATION_CHECK_OUTCOMES = [
  /** Parent, tree, pull request head and target all match: the run's pull request. */
  'verified',
  /** The branch holds exactly the tested code on the pinned base; no pull request exists. */
  'branch_without_pull_request',
  /** No branch of that name (deleted, never pushed, or not visible): unresolved. */
  'branch_missing',
  /** The branch's commit does not have exactly the pinned base as its parent. */
  'branch_other_parent',
  /** The branch's commit holds another tree (other content, or force-pushed). */
  'branch_other_tree',
  'pull_request_head_moved',
  'pull_request_retargeted',
  'pull_request_closed',
  'pull_request_other_repository',
  /** The provider did not answer (timeout, unreachable, rate limited, refused): unresolved. */
  'provider_unavailable',
  /** The provider's answer was incomplete or malformed, or the tree is not predictable. */
  'incomplete_response',
] as const;
export type PublicationCheckOutcome = (typeof PUBLICATION_CHECK_OUTCOMES)[number];

export type Comparison = 'match' | 'mismatch' | 'unknown';

export interface PublicationInspection {
  outcome: PublicationCheckOutcome;
  /** Provider text (untrusted, plain text) explaining an unresolved read, or null. */
  detail: string | null;
  expected: { baseSha: string; treeSha: string | null; baseBranch: string };
  observed: {
    branchSha: string | null;
    treeSha: string | null;
    parents: string[] | null;
    pullRequest: {
      number: number;
      url: string;
      state: 'open' | 'closed' | 'merged';
      headSha: string;
      baseBranch: string;
    } | null;
    /** How many pull requests the provider listed for the branch (null: not read). */
    pullRequests: number | null;
  };
  comparison: { parent: Comparison; tree: Comparison; head: Comparison; target: Comparison };
}

/** Provider failures that leave the effect unresolved, by kind. */
function unresolved(e: unknown): { outcome: PublicationCheckOutcome; detail: string } {
  if (!(e instanceof ProviderError)) throw e;
  const malformed = /malformed|does not match/i.test(e.message);
  return {
    outcome:
      !malformed &&
      (e.status === 0 ||
        e.status === 429 ||
        e.status >= 500 ||
        e.status === 401 ||
        e.status === 403)
        ? 'provider_unavailable'
        : 'incomplete_response',
    detail: e.message.slice(0, 300),
  };
}

/**
 * Inspects the run's branch and pull request (reads only). `expected.changes` are the run's
 * verified final files; `expected.baseSha` the pinned base the workspace was prepared from.
 */
export async function inspectPublication(
  reader: PublicationReader,
  owner: string,
  name: string,
  expected: {
    branch: string;
    baseSha: string;
    baseBranch: string;
    changes: readonly { path: string; content: string | null }[];
  },
): Promise<PublicationInspection> {
  const out: PublicationInspection = {
    outcome: 'incomplete_response',
    detail: null,
    expected: { baseSha: expected.baseSha, treeSha: null, baseBranch: expected.baseBranch },
    observed: {
      branchSha: null,
      treeSha: null,
      parents: null,
      pullRequest: null,
      pullRequests: null,
    },
    comparison: { parent: 'unknown', tree: 'unknown', head: 'unknown', target: 'unknown' },
  };
  const fail = (e: unknown) => {
    const u = unresolved(e);
    return { ...out, outcome: u.outcome, detail: u.detail };
  };

  let head: BranchCommit | null;
  try {
    head = await reader.getBranchCommit(owner, name, expected.branch);
  } catch (e) {
    return fail(e);
  }
  if (head) {
    out.observed.branchSha = head.sha;
    out.observed.treeSha = head.treeSha;
    out.observed.parents = head.parents;
    out.comparison.parent =
      head.parents.length === 1 && head.parents[0] === expected.baseSha ? 'match' : 'mismatch';
  }

  let list: PullRequestInfo[];
  try {
    list = await reader.listBranchPullRequests(owner, name, expected.branch);
  } catch (e) {
    return fail(e);
  }
  out.observed.pullRequests = list.length;
  const commit = head?.sha ?? '';
  const ok = head
    ? list.find((p) => pullRequestProblem(p, owner, name, commit, expected.baseBranch) === null)
    : undefined;
  let shown: PullRequestInfo | undefined = ok;
  let worst: PullRequestProblem | null = null;
  if (!ok)
    for (const p of list) {
      const k =
        pullRequestProblem(p, owner, name, commit, expected.baseBranch) ??
        'pull_request_head_moved';
      if (worst === null || RANK.indexOf(k) < RANK.indexOf(worst)) {
        worst = k;
        shown = p;
      }
    }
  if (shown) {
    out.observed.pullRequest = {
      number: shown.number,
      url: shown.url,
      state: shown.state,
      headSha: shown.headSha,
      baseBranch: shown.baseBranch,
    };
    out.comparison.head = head ? (shown.headSha === head.sha ? 'match' : 'mismatch') : 'unknown';
    out.comparison.target = shown.baseBranch === expected.baseBranch ? 'match' : 'mismatch';
  }
  if (!head) return { ...out, outcome: 'branch_missing' };

  // The expected tree: the pinned base's tree (read) with the run's files, hashed here.
  let base: CommitTree;
  try {
    base = await reader.readCommitTree(owner, name, expected.baseSha);
  } catch (e) {
    return fail(e);
  }
  const want = treeWithChangesSha(base, expected.changes);
  out.expected.treeSha = want;
  if (want === null)
    return {
      ...out,
      outcome: 'incomplete_response',
      detail: base.truncated
        ? 'the provider truncated the base tree listing'
        : 'the expected tree could not be derived from the base tree listing',
    };
  out.comparison.tree = head.treeSha === want ? 'match' : 'mismatch';

  // The same order as publication: the branch first, then its pull request.
  if (out.comparison.parent === 'mismatch') return { ...out, outcome: 'branch_other_parent' };
  if (out.comparison.tree === 'mismatch') return { ...out, outcome: 'branch_other_tree' };
  if (ok) return { ...out, outcome: 'verified' };
  if (worst) return { ...out, outcome: worst };
  return { ...out, outcome: 'branch_without_pull_request' };
}
