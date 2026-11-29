import { createHash } from 'node:crypto';
import {
  ProviderError,
  type BranchCommit,
  type PullRequestInfo,
  type RepositoryService,
} from '@aicos/integrations';

/**
 * Verified publication (ADR-0122). A publication retried after a lost acknowledgement looks up
 * what an earlier attempt created, by the run's branch name. What it finds is recorded as the
 * run's publication only when it holds exactly the code the worker tested: the branch commit's
 * only parent is the expected base and its git tree is the tested tree (the base tree with the
 * run's changes, content-addressed by the provider), and the pull request is in the run's own
 * repository, for that branch, at that commit, against the destination branch, and not closed.
 * Anything else is a conflict: the branch is never overwritten, no second pull request is opened
 * and no evidence is recorded.
 */

/** The branch of a run: the full run id (ADR-0122). */
export const runBranch = (runId: string) => `aicos/run-${runId}`;
/** Runs prepared before ADR-0122 publish on the eight-character branch they started with. */
export const legacyRunBranch = (runId: string) => `aicos/run-${runId.slice(0, 8)}`;

/**
 * The branch a run publishes on: the one recorded when its workspace was prepared, or (for a run
 * prepared before ADR-0122, which recorded none) the original eight-character rule.
 */
export function publicationBranch(runId: string, prepared: { branch?: unknown }): string {
  return prepared.branch === runBranch(runId) ? runBranch(runId) : legacyRunBranch(runId);
}

/**
 * The workspace revision a test report is bound to: the base commit plus the content of every
 * changed path (sorted), as one digest. The same revision on the platform and on a pool.
 */
export function workspaceRevision(
  baseSha: string,
  files: readonly { path: string; content: string }[],
): string {
  const h = createHash('sha256');
  h.update(`base ${baseSha}\n`);
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const c = createHash('sha256').update(f.content, 'utf8').digest('hex');
    h.update(`${f.path}\0${c}\n`);
  }
  return `sha256:${h.digest('hex')}`;
}

export const PUBLICATION_CONFLICT_KINDS = [
  /** The branch's commit does not have exactly the expected base as its parent. */
  'branch_other_parent',
  /** The branch's commit holds another tree (a file added, changed or missing). */
  'branch_other_tree',
  /** The pull request's head is not the verified branch commit (pushed or force-pushed). */
  'pull_request_head_moved',
  /** The pull request targets another branch than the destination. */
  'pull_request_retargeted',
  /** The pull request for the branch was closed without merge. */
  'pull_request_closed',
  /** The pull request is not in the run's repository (a fork, or another repository). */
  'pull_request_other_repository',
] as const;
export type PublicationConflictKind = (typeof PUBLICATION_CONFLICT_KINDS)[number];

export interface ObservedPullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  headSha: string;
  baseBranch: string;
}

export interface PublicationConflict {
  kind: PublicationConflictKind;
  message: string;
  branch: string;
  expected: { baseSha: string; treeSha: string; baseBranch: string };
  observed: {
    branchSha: string | null;
    treeSha: string | null;
    parents: string[] | null;
    pullRequest: ObservedPullRequest | null;
  };
}

export type Publication =
  | {
      status: 'published';
      /** True when the branch or the pull request existed from an earlier attempt. */
      recovered: boolean;
      commit: { sha: string; treeSha: string };
      pr: PullRequestInfo;
    }
  | { status: 'conflict'; conflict: PublicationConflict };

const observedPr = (p: PullRequestInfo): ObservedPullRequest => ({
  number: p.number,
  url: p.url,
  state: p.state,
  headSha: p.headSha,
  baseBranch: p.baseBranch,
});

const MESSAGES: Record<PublicationConflictKind, string> = {
  branch_other_parent:
    'the run branch already exists on another base commit, so it does not hold the tested code',
  branch_other_tree:
    'the run branch already exists with other file content than the tested workspace',
  pull_request_head_moved:
    "the pull request for the run branch is at another commit than the run's verified commit",
  pull_request_retargeted:
    'the pull request for the run branch targets another branch than the destination',
  pull_request_closed: 'the pull request for the run branch was closed without merge',
  pull_request_other_repository: "the pull request is not in the run's repository",
};

/** The plain-words explanation of a conflict kind. */
export const conflictMessage = (kind: PublicationConflictKind) => MESSAGES[kind];

/** Lower ranks are the better explanation when several pull requests exist for the branch. */
const RANK: PublicationConflictKind[] = [
  'pull_request_closed',
  'pull_request_retargeted',
  'pull_request_head_moved',
  'pull_request_other_repository',
];

function prProblem(
  p: PullRequestInfo,
  owner: string,
  name: string,
  commitSha: string,
  baseBranch: string,
): PublicationConflictKind | null {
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

/**
 * Publishes the run's changes on its branch and opens (or recovers) its pull request, verifying
 * everything it finds (see the module comment). Provider failures throw ProviderError as before;
 * a found mismatch is returned as a conflict.
 */
export async function publishVerified(
  gh: RepositoryService,
  owner: string,
  name: string,
  input: {
    branch: string;
    baseSha: string;
    base: string;
    commitMessage: string;
    changes: { path: string; content: string }[];
    title: string;
    body: string;
    /** ADR-0074: opened as a draft unless the pre-publication tests passed. */
    draft?: boolean;
  },
): Promise<Publication> {
  const expectedTree = await gh.treeWithChanges(owner, name, input.baseSha, input.changes);
  const expected = { baseSha: input.baseSha, treeSha: expectedTree, baseBranch: input.base };
  const conflict = (
    kind: PublicationConflictKind,
    head: BranchCommit | null,
    pr: PullRequestInfo | null,
  ): Publication => ({
    status: 'conflict',
    conflict: {
      kind,
      message: MESSAGES[kind],
      branch: input.branch,
      expected,
      observed: {
        branchSha: head?.sha ?? null,
        treeSha: head?.treeSha ?? null,
        parents: head?.parents ?? null,
        pullRequest: pr ? observedPr(pr) : null,
      },
    },
  });

  const before = await gh.getBranchCommit(owner, name, input.branch);
  if (!before)
    await gh.commitToNewBranch(
      owner,
      name,
      input.branch,
      input.baseSha,
      input.commitMessage,
      input.changes,
    );
  // Re-read after creating: a concurrent attempt may have created it first (never overwritten).
  const head = before ?? (await gh.getBranchCommit(owner, name, input.branch));
  if (!head)
    throw new ProviderError('the run branch is missing right after it was created', 0, true);
  if (head.parents.length !== 1 || head.parents[0] !== input.baseSha)
    return conflict('branch_other_parent', head, null);
  if (head.treeSha !== expectedTree) return conflict('branch_other_tree', head, null);

  const evaluate = (list: PullRequestInfo[]): Publication | null => {
    if (list.length === 0) return null;
    const ok = list.find((p) => prProblem(p, owner, name, head.sha, input.base) === null);
    if (ok)
      return {
        status: 'published',
        recovered: true,
        commit: { sha: head.sha, treeSha: head.treeSha },
        pr: ok,
      };
    let worst: { p: PullRequestInfo; k: PublicationConflictKind } | null = null;
    for (const p of list) {
      const k = prProblem(p, owner, name, head.sha, input.base) ?? 'pull_request_head_moved';
      if (!worst || RANK.indexOf(k) < RANK.indexOf(worst.k)) worst = { p, k };
    }
    return worst ? conflict(worst.k, head, worst.p) : null;
  };

  const found = evaluate(await gh.listBranchPullRequests(owner, name, input.branch));
  if (found) return found;
  let opened: PullRequestInfo;
  try {
    opened = await gh.openPullRequest(owner, name, {
      head: input.branch,
      base: input.base,
      title: input.title,
      body: input.body,
      ...(input.draft ? { draft: true } : {}),
    });
  } catch (e) {
    // 422: a pull request for the branch appeared meanwhile; it is verified like any other.
    if (!(e instanceof ProviderError) || e.status !== 422) throw e;
    const again = evaluate(await gh.listBranchPullRequests(owner, name, input.branch));
    if (again) return again;
    throw e;
  }
  const problem = prProblem(opened, owner, name, head.sha, input.base);
  if (problem) return conflict(problem, head, opened);
  return {
    status: 'published',
    recovered: before !== null,
    commit: { sha: head.sha, treeSha: head.treeSha },
    pr: opened,
  };
}
