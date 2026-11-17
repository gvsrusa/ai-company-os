/**
 * Provider-neutral repository contract (PRD INT-003, SAD §12.1). Adapters declare capabilities;
 * callers check them instead of assuming every provider supports every operation.
 */
export type RepositoryCapability =
  'read' | 'branch' | 'commit' | 'pull_request' | 'checks' | 'webhooks';

export interface RepositoryInfo {
  providerRepoId: string;
  owner: string;
  name: string;
  defaultBranch: string;
  visibility: 'public' | 'private';
  headSha: string;
}

export interface FileChange {
  path: string;
  /** UTF-8 content; null deletes the file. */
  content: string | null;
}

/** Explicit commit identity; omitted, the provider uses the authenticated account. */
export interface CommitAuthor {
  name: string;
  email: string;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  headBranch: string;
  headSha: string;
  baseBranch: string;
  /** When the pull request was merged (ISO 8601); null unless merged. */
  mergedAt: string | null;
}

export interface MergeResult {
  merged: true;
  mergeCommitSha: string;
}

export interface CheckRunInfo {
  name: string;
  status: string;
  conclusion: string | null;
  url: string | null;
}

export interface ChecksSummary {
  status: 'unknown' | 'pending' | 'success' | 'failure' | 'neutral';
  runs: CheckRunInfo[];
}

export interface RepositoryService {
  readonly provider: string;
  capabilities(): RepositoryCapability[];
  whoAmI(): Promise<{ login: string; scopes: string[] }>;
  getRepository(owner: string, name: string): Promise<RepositoryInfo>;
  /** Downloads the tree at `ref` as a gzipped tarball. */
  downloadTarball(owner: string, name: string, ref: string): Promise<Uint8Array>;
  /** Creates one commit with the changes on a new branch from `baseSha`. Idempotent per branch. */
  commitToNewBranch(
    owner: string,
    name: string,
    branch: string,
    baseSha: string,
    message: string,
    changes: FileChange[],
    author?: CommitAuthor,
  ): Promise<{ sha: string }>;
  openPullRequest(
    owner: string,
    name: string,
    input: { head: string; base: string; title: string; body: string },
  ): Promise<PullRequestInfo>;
  findPullRequest(owner: string, name: string, head: string): Promise<PullRequestInfo | null>;
  getPullRequest(owner: string, name: string, number: number): Promise<PullRequestInfo>;
  getChecks(owner: string, name: string, sha: string): Promise<ChecksSummary>;
  /** Merges only while the head is still `expectedHeadSha`; refusals are ProviderConflict. */
  mergePullRequest(
    owner: string,
    name: string,
    number: number,
    expectedHeadSha: string,
    commitTitle?: string,
  ): Promise<MergeResult>;
}

export function summarizeChecks(runs: CheckRunInfo[]): ChecksSummary['status'] {
  if (runs.length === 0) return 'unknown';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  if (
    runs.some((r) =>
      ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(
        r.conclusion ?? '',
      ),
    )
  )
    return 'failure';
  if (runs.every((r) => ['success', 'skipped', 'neutral'].includes(r.conclusion ?? '')))
    return runs.some((r) => r.conclusion === 'success') ? 'success' : 'neutral';
  return 'neutral';
}
