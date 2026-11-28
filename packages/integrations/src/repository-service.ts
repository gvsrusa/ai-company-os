/**
 * Provider-neutral repository contract (PRD INT-003, SAD §12.1). Adapters declare capabilities;
 * callers check them instead of assuming every provider supports every operation.
 */
export type RepositoryCapability =
  | 'read'
  | 'branch'
  | 'commit'
  | 'pull_request'
  | 'checks'
  | 'webhooks'
  /** Lists CI workflow runs for a commit (GitHub Actions). */
  | 'workflow_runs'
  /** Records deployments and their statuses with the provider (GitHub Deployments). */
  | 'deployments'
  /** Compares two commits: ahead/behind counts and the commits between them (bounded). */
  | 'compare';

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
  /** The commit the merge produced on the base branch; null unless merged. */
  mergeCommitSha: string | null;
}

/** One CI workflow run for a commit (GitHub Actions). */
export interface WorkflowRunInfo {
  id: string;
  name: string | null;
  headSha: string;
  /** Provider status: queued, in_progress, completed, waiting, requested, pending. */
  status: string;
  /** Provider conclusion once completed (success, failure, startup_failure, …). */
  conclusion: string | null;
  url: string | null;
  startedAt: string | null;
  /** The run's last update; its finish time once completed. */
  updatedAt: string | null;
}

/** An open Dependabot alert as GitHub reports it (provider text is untrusted). */
export interface DependabotAlertInfo {
  number: number;
  url: string | null;
  ghsaId: string | null;
  summary: string | null;
  severity: string | null;
  ecosystem: string | null;
  packageName: string | null;
  manifestPath: string | null;
  vulnerableRange: string | null;
}

/** A paginated Dependabot read; `complete` only when every page was read. */
export interface DependabotAlertRead {
  alerts: DependabotAlertInfo[];
  pages: number;
  complete: boolean;
  /** Why the read stopped early (page cap, failed page, unfollowable link). */
  incomplete: string | null;
}

/** A deployment recorded with the provider (GitHub Deployments API). */
export interface ProviderDeployment {
  id: string;
  sha: string;
  environment: string;
  url: string;
  createdAt: string;
}

/** One status of a provider deployment, newest first when listed. */
export interface ProviderDeploymentStatus {
  id: string;
  state: string;
  description: string | null;
  environmentUrl: string | null;
  logUrl: string | null;
  createdAt: string;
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

/** One file read from a repository at a revision (`getFile`). */
export interface RepositoryFile {
  path: string;
  /** The revision that was read (branch name or commit sha, as requested). */
  ref: string;
  /** Provider blob id (git object sha). */
  blobSha: string;
  size: number;
  content: Uint8Array;
}

/** Most commits `compareCommits` lists for a range; longer ranges are reported truncated. */
export const MAX_COMPARE_COMMITS = 250;

/**
 * The relation of `head` to `base` (`compareCommits`), as the provider computed it. `commits`
 * are the commits reachable from head and not from base (`base..head`), at most
 * MAX_COMPARE_COMMITS of them; `truncated` when the range holds more than were listed.
 */
export interface CommitComparison {
  /**
   * ahead: head contains base plus more; behind: base contains head plus more; identical;
   * diverged: each has commits the other lacks.
   */
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  aheadBy: number;
  behindBy: number;
  /** The best common ancestor, when the provider names one. */
  mergeBaseSha: string | null;
  commits: { sha: string }[];
  truncated: boolean;
}

/** Largest file `getFile` returns; larger files are refused (ProviderError 413). */
export const MAX_REPOSITORY_FILE_BYTES = 1024 * 1024;

const PATH_SEGMENT = /^[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]{0,254}$/;

/**
 * A repository-relative file path: `/`-separated segments of safe characters, no empty, `.` or
 * `..` segments, no leading `-` or `/`, at most 300 characters. Returns null when acceptable,
 * otherwise the reason. Shared by the adapters and the catalog (interface `sourcePath`).
 */
export function repositoryPathProblem(path: string): string | null {
  if (path.length === 0 || path.length > 300) return 'must be 1 to 300 characters';
  const parts = path.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..')
      return 'must not contain empty, . or .. segments';
    if (!PATH_SEGMENT.test(part))
      return 'segments may contain only letters, digits and . _ @ + = , ~ - (not leading . or -)';
  }
  return null;
}

export interface RepositoryService {
  readonly provider: string;
  capabilities(): RepositoryCapability[];
  whoAmI(): Promise<{ login: string; scopes: string[] }>;
  getRepository(owner: string, name: string): Promise<RepositoryInfo>;
  /**
   * Reads one file at `ref` (default: the default branch head). Missing files are ProviderError
   * 404; files over MAX_REPOSITORY_FILE_BYTES are ProviderError 413. Capability `read`.
   */
  getFile(owner: string, name: string, path: string, ref?: string): Promise<RepositoryFile>;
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
  /**
   * Compares two commits (capability `compare`): `base..head`, bounded by MAX_COMPARE_COMMITS.
   * Unknown commits are ProviderError 404.
   */
  compareCommits(
    owner: string,
    name: string,
    base: string,
    head: string,
  ): Promise<CommitComparison>;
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
