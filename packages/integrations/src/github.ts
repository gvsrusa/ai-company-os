import {
  MAX_COMPARE_COMMITS,
  MAX_REPOSITORY_FILE_BYTES,
  repositoryPathProblem,
  DEFAULT_CHECK_READ_BUDGET,
  summarizeCheckRead,
  type BranchCommit,
  type CheckReadBudget,
  type CheckRunInfo,
  type ChecksCompleteness,
  type ChecksSummary,
  type CommitAuthor,
  type CommitComparison,
  type DependabotAlertInfo,
  type DependabotAlertRead,
  type FileChange,
  type MergeResult,
  type ProviderDeployment,
  type ProviderDeploymentStatus,
  type PullRequestInfo,
  type RepositoryCapability,
  type RepositoryFile,
  type RepositoryInfo,
  type RepositoryService,
  type WorkflowRunAttemptRead,
  type WorkflowRunInfo,
  type WorkflowRunRead,
} from './repository-service.js';
import type { CommitTree, TreeEntry } from './publication-inspection.js';
import type {
  TrackerContainer,
  TrackerItem,
  TrackerItemWrite,
  TrackerService,
} from './tracker-service.js';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

/**
 * The provider refused because the target is not in the expected state (GitHub 405 "not
 * mergeable" or 409 "head branch was modified"). Never transient: the caller must re-check.
 */
export class ProviderConflict extends ProviderError {
  constructor(message: string, status: number) {
    super(message, status, false);
  }
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const SHA = /^[0-9a-f]{40}$/;
const enc = encodeURIComponent;

/**
 * The `rel="next"` target of a Link header as a path on `baseUrl`. A link to any other origin
 * yields a sentinel path that the caller cannot follow (the token never leaves GitHub's host).
 */
export function nextLink(header: string | null, baseUrl: string): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part.trim());
    if (!m?.[1]) continue;
    let u: URL;
    try {
      u = new URL(m[1], baseUrl);
    } catch {
      return FOREIGN_LINK;
    }
    const base = new URL(baseUrl);
    if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname.replace(/\/$/, '')))
      return FOREIGN_LINK;
    return `${u.pathname.slice(base.pathname.replace(/\/$/, '').length)}${u.search}`;
  }
  return null;
}
export const FOREIGN_LINK = '\u0000foreign';

/** Bounds of a deployment lookup (ADR-0078): at most this many pages, and no new page after. */
export interface DeploymentLookupBudget {
  maxPages: number;
  maxMillis: number;
}
export const DEFAULT_DEPLOYMENT_LOOKUP_BUDGET: DeploymentLookupBudget = {
  maxPages: 10,
  maxMillis: 20_000,
};
/** Bounds of a workflow-run read of one commit (ADR-0085). */
export interface WorkflowRunBudget {
  maxPages: number;
  maxMillis: number;
}
export const DEFAULT_WORKFLOW_RUN_BUDGET: WorkflowRunBudget = { maxPages: 5, maxMillis: 15_000 };
/** The result of `findPlatformDeployment`: only `absent` permits creating a deployment. */
export type DeploymentLookup =
  | { outcome: 'found'; pages: number; deployment: ProviderDeployment }
  | { outcome: 'absent'; pages: number }
  | { outcome: 'inconclusive'; pages: number; reason: string }
  /** One exact match was read, but the listing is incomplete: an unread page may hold another
   * (ADR-0084). Nothing is attached or created. */
  | { outcome: 'candidate'; pages: number; reason: string; candidateId: string }
  | { outcome: 'conflict'; pages: number; ids: string[]; reason: string };

function check(kind: string, value: string, re: RegExp) {
  if (!re.test(value) || value.includes('..'))
    throw new ProviderError(`invalid ${kind}`, 400, false);
}

/** A check run's producing GitHub App (ADR-0079): numeric id and slug, or null if not given. */
function checkRunApp(a: unknown): { id: string; slug: string | null } | null {
  if (!a || typeof a !== 'object') return null;
  const { id, slug } = a as { id?: unknown; slug?: unknown };
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
  return {
    id: String(id),
    slug: typeof slug === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(slug) ? slug : null,
  };
}

/** A provider timestamp, kept only when it parses (ISO 8601). */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * GitHub REST adapter (API version 2022-11-28). Uses only documented endpoints; the token is
 * held in memory for the adapter's lifetime and never logged.
 */
export class GitHubRepositoryService implements RepositoryService {
  readonly provider = 'github';

  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = 'https://api.github.com',
  ) {}

  capabilities(): RepositoryCapability[] {
    return [
      'read',
      'branch',
      'commit',
      'pull_request',
      'checks',
      'webhooks',
      'workflow_runs',
      'deployments',
      'compare',
    ];
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    accept = 'application/vnd.github+json',
  ): Promise<T> {
    const res = await this.send(method, path, body, accept);
    if (accept.includes('json')) return (await res.json()) as T;
    return new Uint8Array(await res.arrayBuffer()) as T;
  }

  /** A JSON request to a GitHub REST path (used by the GitHub Issues tracker). */
  request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.call<T>(method, path, body);
  }

  /** One page of a paginated GET plus the `rel="next"` path from the Link header, if any. */
  private async page<T>(path: string): Promise<{ data: T; next: string | null }> {
    const res = await this.send('GET', path, undefined, 'application/vnd.github+json');
    return { data: (await res.json()) as T, next: nextLink(res.headers.get('link'), this.baseUrl) };
  }

  private async send(method: string, path: string, body: unknown, accept: string) {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: accept,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'aicos-integration-hub',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
        redirect: 'follow',
      });
    } catch (e) {
      throw new ProviderError(`GitHub unreachable (${(e as Error).name})`, 0, true);
    }
    if (!res.ok) {
      const transient =
        res.status >= 500 ||
        res.status === 429 ||
        (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0');
      let message = `GitHub returned ${res.status}`;
      try {
        const j = (await res.json()) as { message?: unknown };
        if (typeof j.message === 'string') message += `: ${j.message.slice(0, 200)}`;
      } catch {
        /* non-JSON error body */
      }
      throw new ProviderError(message, res.status, transient);
    }
    return res;
  }

  async whoAmI() {
    const res = await this.fetchImpl(`${this.baseUrl}/user`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'aicos-integration-hub',
      },
      signal: AbortSignal.timeout(15_000),
    }).catch((e: unknown) => {
      throw new ProviderError(`GitHub unreachable (${(e as Error).name})`, 0, true);
    });
    if (!res.ok)
      throw new ProviderError(`GitHub returned ${res.status}`, res.status, res.status >= 500);
    const scopes = (res.headers.get('x-oauth-scopes') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const j = (await res.json()) as { login: string };
    return { login: j.login, scopes };
  }

  async getRepository(owner: string, name: string): Promise<RepositoryInfo> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    const r = await this.call<{
      id: number;
      name: string;
      owner: { login: string };
      default_branch: string;
      private: boolean;
    }>('GET', `/repos/${enc(owner)}/${enc(name)}`);
    const head = await this.call<{ object: { sha: string } }>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/git/ref/heads/${enc(r.default_branch)}`,
    );
    return {
      providerRepoId: String(r.id),
      owner: r.owner.login,
      name: r.name,
      defaultBranch: r.default_branch,
      visibility: r.private ? 'private' : 'public',
      headSha: head.object.sha,
    };
  }

  /** Contents API (`GET /repos/{o}/{r}/contents/{path}`): base64 content, 1 MB cap. */
  async getFile(owner: string, name: string, path: string, ref?: string): Promise<RepositoryFile> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    const problem = repositoryPathProblem(path);
    if (problem) throw new ProviderError(`invalid path: ${problem}`, 400, false);
    if (ref !== undefined && !SHA.test(ref)) check('ref', ref, BRANCH);
    const r = await this.call<{
      type?: string;
      size?: number;
      sha?: string;
      encoding?: string;
      content?: string;
    }>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/contents/${path.split('/').map(enc).join('/')}${
        ref ? `?ref=${enc(ref)}` : ''
      }`,
    );
    if (r.type !== 'file' || typeof r.sha !== 'string' || typeof r.size !== 'number')
      throw new ProviderError('not a file', 404, false);
    // Over 1 MB GitHub answers with encoding "none" and no content; refuse either way.
    if (r.size > MAX_REPOSITORY_FILE_BYTES)
      throw new ProviderError('file exceeds 1 MB', 413, false);
    if (r.encoding !== 'base64' || typeof r.content !== 'string')
      throw new ProviderError('file content unavailable', 413, false);
    const content = new Uint8Array(Buffer.from(r.content.replace(/\s/g, ''), 'base64'));
    if (content.byteLength !== r.size)
      throw new ProviderError('file content does not match its size', 502, true);
    return { path, ref: ref ?? 'HEAD', blobSha: r.sha, size: r.size, content };
  }

  async downloadTarball(owner: string, name: string, ref: string): Promise<Uint8Array> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('ref', ref, SHA);
    return this.call<Uint8Array>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/tarball/${ref}`,
      undefined,
      'application/vnd.github.raw',
    );
  }

  async commitToNewBranch(
    owner: string,
    name: string,
    branch: string,
    baseSha: string,
    message: string,
    changes: FileChange[],
    author?: CommitAuthor,
  ) {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('branch', branch, BRANCH);
    check('sha', baseSha, SHA);
    const base = `/repos/${enc(owner)}/${enc(name)}`;
    // Idempotent: if a previous attempt already created the branch, reuse its commit.
    try {
      const existing = await this.call<{ object: { sha: string } }>(
        'GET',
        this.branchPath(owner, name, branch),
      );
      return { sha: existing.object.sha };
    } catch (e) {
      if (!(e instanceof ProviderError) || e.status !== 404) throw e;
    }
    const tree = await this.buildTree(base, baseSha, changes);
    const commit = await this.call<{ sha: string }>('POST', `${base}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [baseSha],
      ...(author ? { author: { name: author.name, email: author.email } } : {}),
    });
    try {
      await this.call('POST', `${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
    } catch (e) {
      // 422: the branch appeared meanwhile (a concurrent attempt). Its commit is returned for
      // the caller to verify (ADR-0122); it is never overwritten.
      if (!(e instanceof ProviderError) || e.status !== 422) throw e;
      const now = await this.getBranchCommit(owner, name, branch);
      if (!now) throw e;
      return { sha: now.sha };
    }
    return { sha: commit.sha };
  }

  private branchPath(owner: string, name: string, branch: string) {
    return `/repos/${enc(owner)}/${enc(name)}/git/ref/heads/${branch.split('/').map(enc).join('/')}`;
  }

  /** ADR-0122: `GET git/ref/heads/{branch}` then `GET git/commits/{sha}`; 404 → null. */
  async getBranchCommit(owner: string, name: string, branch: string): Promise<BranchCommit | null> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('branch', branch, BRANCH);
    let ref: { ref?: unknown; object?: { sha?: unknown; type?: unknown } };
    try {
      ref = await this.call('GET', this.branchPath(owner, name, branch));
    } catch (e) {
      if (e instanceof ProviderError && e.status === 404) return null;
      throw e;
    }
    // GitHub answers a prefix of several refs with an array (no exact match): no such branch.
    if (Array.isArray(ref) || ref.ref !== `refs/heads/${branch}`) return null;
    const sha = ref.object?.sha;
    if (typeof sha !== 'string' || !SHA.test(sha))
      throw new ProviderError('malformed branch reference', 502, true);
    const c = await this.call<{ sha?: unknown; tree?: { sha?: unknown }; parents?: unknown }>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/git/commits/${sha}`,
    );
    const tree = c.tree?.sha;
    const parents = Array.isArray(c.parents)
      ? c.parents.map((p) => (p as { sha?: unknown } | null)?.sha)
      : null;
    if (
      typeof tree !== 'string' ||
      !SHA.test(tree) ||
      !parents ||
      !parents.every((p): p is string => typeof p === 'string' && SHA.test(p))
    )
      throw new ProviderError('malformed commit', 502, true);
    return { sha, treeSha: tree, parents };
  }

  /**
   * ADR-0167: a commit's root tree and its recursive listing (`GET git/commits/{sha}` then
   * `GET git/trees/{tree}?recursive=1`). Reads only; `truncated` as GitHub reports it.
   */
  async readCommitTree(owner: string, name: string, commitSha: string): Promise<CommitTree> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', commitSha, SHA);
    const base = `/repos/${enc(owner)}/${enc(name)}`;
    const c = await this.call<{ tree?: { sha?: unknown } }>(
      'GET',
      `${base}/git/commits/${commitSha}`,
    );
    const root = c.tree?.sha;
    if (typeof root !== 'string' || !SHA.test(root))
      throw new ProviderError('malformed commit', 502, true);
    const t = await this.call<{ sha?: unknown; tree?: unknown; truncated?: unknown }>(
      'GET',
      `${base}/git/trees/${root}?recursive=1`,
    );
    if (t.sha !== root || !Array.isArray(t.tree) || typeof t.truncated !== 'boolean')
      throw new ProviderError('malformed tree listing', 502, true);
    const entries: TreeEntry[] = [];
    for (const raw of t.tree as unknown[]) {
      const e = raw as { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown };
      if (
        typeof e.path !== 'string' ||
        typeof e.mode !== 'string' ||
        (e.type !== 'blob' && e.type !== 'tree' && e.type !== 'commit') ||
        typeof e.sha !== 'string' ||
        !SHA.test(e.sha)
      )
        throw new ProviderError('malformed tree listing', 502, true);
      entries.push({ path: e.path, mode: e.mode, type: e.type, sha: e.sha });
    }
    return { treeSha: root, entries, truncated: t.truncated };
  }

  /** ADR-0122: `POST git/trees` with the base commit's tree, as commitToNewBranch builds it. */
  async treeWithChanges(owner: string, name: string, baseSha: string, changes: FileChange[]) {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', baseSha, SHA);
    const base = `/repos/${enc(owner)}/${enc(name)}`;
    return (await this.buildTree(base, baseSha, changes)).sha;
  }

  private async buildTree(base: string, baseSha: string, changes: FileChange[]) {
    const baseCommit = await this.call<{ tree: { sha: string } }>(
      'GET',
      `${base}/git/commits/${baseSha}`,
    );
    const tree = await this.call<{ sha: string }>('POST', `${base}/git/trees`, {
      base_tree: baseCommit.tree.sha,
      tree: changes.map((c) => ({
        path: c.path,
        mode: '100644',
        type: 'blob',
        ...(c.content === null ? { sha: null } : { content: c.content }),
      })),
    });
    if (typeof tree.sha !== 'string' || !SHA.test(tree.sha))
      throw new ProviderError('malformed tree', 502, true);
    return tree;
  }

  private toPr(p: {
    number: number;
    html_url: string;
    state: string;
    merged_at: string | null;
    merge_commit_sha?: string | null;
    merged_by?: { login?: unknown } | null;
    head: { ref: string; sha: string; repo?: { full_name?: unknown } | null };
    base: { ref: string };
  }): PullRequestInfo {
    // GitHub fills merge_commit_sha with a test merge for open PRs; only a merge's commit counts.
    const mergeCommit =
      p.merged_at && typeof p.merge_commit_sha === 'string' && SHA.test(p.merge_commit_sha)
        ? p.merge_commit_sha
        : null;
    return {
      number: p.number,
      url: p.html_url,
      state: p.merged_at ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      headBranch: p.head.ref,
      headSha: p.head.sha,
      baseBranch: p.base.ref,
      mergedAt: p.merged_at,
      mergeCommitSha: mergeCommit,
      // ADR-0082: who GitHub says merged it, as reported (a login, never interpreted).
      ...(p.merged_at &&
      typeof p.merged_by?.login === 'string' &&
      /^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(p.merged_by.login)
        ? { mergedBy: p.merged_by.login }
        : {}),
      ...(typeof p.head.repo?.full_name === 'string'
        ? { headRepository: p.head.repo.full_name }
        : {}),
    };
  }

  async openPullRequest(
    owner: string,
    name: string,
    input: { head: string; base: string; title: string; body: string; draft?: boolean },
  ) {
    check('branch', input.head, BRANCH);
    check('branch', input.base, BRANCH);
    const p = await this.call<Parameters<GitHubRepositoryService['toPr']>[0]>(
      'POST',
      `/repos/${enc(owner)}/${enc(name)}/pulls`,
      {
        head: input.head,
        base: input.base,
        title: input.title.slice(0, 250),
        body: input.body.slice(0, 60_000),
        ...(input.draft ? { draft: true } : {}),
      },
    );
    return this.toPr(p);
  }

  async findPullRequest(owner: string, name: string, head: string) {
    check('branch', head, BRANCH);
    const list = await this.call<Parameters<GitHubRepositoryService['toPr']>[0][]>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/pulls?state=all&head=${enc(`${owner}:${head}`)}`,
    );
    return list[0] ? this.toPr(list[0]) : null;
  }

  /**
   * ADR-0122: every pull request whose head is exactly `owner:branch` (GitHub's `head` filter),
   * any state, newest first; entries for another head branch or repository are dropped.
   */
  async listBranchPullRequests(owner: string, name: string, branch: string) {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('branch', branch, BRANCH);
    const list = await this.call<Parameters<GitHubRepositoryService['toPr']>[0][]>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/pulls?state=all&per_page=100&sort=created&direction=desc&head=${enc(`${owner}:${branch}`)}`,
    );
    if (!Array.isArray(list)) throw new ProviderError('malformed pull request list', 502, true);
    const full = `${owner}/${name}`.toLowerCase();
    return list
      .map((p) => this.toPr(p))
      .filter(
        (p) =>
          p.headBranch === branch &&
          (p.headRepository === undefined || p.headRepository.toLowerCase() === full),
      );
  }

  async getPullRequest(owner: string, name: string, number: number) {
    if (!Number.isInteger(number) || number <= 0)
      throw new ProviderError('invalid pull request number', 400, false);
    return this.toPr(await this.call('GET', `/repos/${enc(owner)}/${enc(name)}/pulls/${number}`));
  }

  /**
   * Merges the pull request only if its head is still `expectedHeadSha` (GitHub enforces the
   * `sha` precondition). 405 (not mergeable) and 409 (head changed) become ProviderConflict.
   */
  async mergePullRequest(
    owner: string,
    name: string,
    number: number,
    expectedHeadSha: string,
    commitTitle?: string,
  ): Promise<MergeResult> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', expectedHeadSha, SHA);
    if (!Number.isInteger(number) || number <= 0)
      throw new ProviderError('invalid pull request number', 400, false);
    try {
      const r = await this.call<{ sha: string; merged: boolean; message: string }>(
        'PUT',
        `/repos/${enc(owner)}/${enc(name)}/pulls/${number}/merge`,
        {
          sha: expectedHeadSha,
          merge_method: 'merge',
          ...(commitTitle ? { commit_title: commitTitle.slice(0, 250) } : {}),
        },
      );
      if (!r.merged) throw new ProviderConflict(`GitHub did not merge: ${r.message}`, 405);
      return { merged: true, mergeCommitSha: r.sha };
    } catch (e) {
      if (
        e instanceof ProviderError &&
        !(e instanceof ProviderConflict) &&
        [405, 409].includes(e.status)
      )
        throw new ProviderConflict(e.message, e.status);
      throw e;
    }
  }

  /**
   * Check runs of exactly `sha` (`GET /repos/{o}/{r}/commits/{sha}/check-runs`), read page by
   * page (100 each) within `budget` (ADR-0071). The read is `complete` only when every run
   * GitHub reported was read and the reported total did not change between pages; otherwise
   * `truncated` (budget spent, listing short of the total, or runs added mid-read) or
   * `unavailable` (a page failed or was malformed). Runs GitHub attributes to another commit are
   * dropped; a run seen on two pages (the list shifted) is counted once. A partial read reports
   * an observed failure but never success (`summarizeCheckRead`). Bad credentials still throw.
   */
  async getChecks(
    owner: string,
    name: string,
    sha: string,
    budget: CheckReadBudget = DEFAULT_CHECK_READ_BUDGET,
  ): Promise<ChecksSummary> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', sha, SHA);
    type Page = {
      total_count?: unknown;
      check_runs?: {
        id?: unknown;
        head_sha?: unknown;
        name?: unknown;
        status?: unknown;
        conclusion?: unknown;
        html_url?: unknown;
        started_at?: unknown;
        completed_at?: unknown;
        app?: { id?: unknown; slug?: unknown } | null;
      }[];
    };
    const PER_PAGE = 100;
    const path = `/repos/${enc(owner)}/${enc(name)}/commits/${sha}/check-runs`;
    const started = Date.now();
    const runs: CheckRunInfo[] = [];
    const seen = new Set<string>();
    let completeness: ChecksCompleteness = 'complete';
    let reportedTotal: number | null = null;
    let listed = 0;
    for (let page = 1; ; page += 1) {
      if (page > budget.maxPages || (page > 1 && Date.now() - started >= budget.maxMillis)) {
        completeness = 'truncated';
        break;
      }
      let r: Page;
      try {
        r = await this.call<Page>('GET', `${path}?per_page=${PER_PAGE}&page=${page}`);
      } catch (e) {
        if (e instanceof ProviderError && e.status !== 401) {
          completeness = 'unavailable';
          break;
        }
        throw e;
      }
      const list = Array.isArray(r.check_runs) ? r.check_runs : null;
      const total =
        typeof r.total_count === 'number' &&
        Number.isSafeInteger(r.total_count) &&
        r.total_count >= 0
          ? r.total_count
          : null;
      if (!list) {
        completeness = 'unavailable';
        break;
      }
      if (page === 1) reportedTotal = total;
      else if (total !== reportedTotal) {
        // Runs were added or removed while paging: what was read may have skipped some.
        completeness = 'truncated';
        reportedTotal = total;
      }
      listed += list.length;
      for (const c of list) {
        if (typeof c.head_sha === 'string' && c.head_sha !== sha) continue;
        const id =
          typeof c.id === 'number' || (typeof c.id === 'string' && c.id.length > 0)
            ? String(c.id)
            : null;
        if (id !== null) {
          if (seen.has(id)) {
            // The list shifted between pages, so another run may have been skipped.
            completeness = 'truncated';
            continue;
          }
          seen.add(id);
        }
        runs.push({
          id,
          name: typeof c.name === 'string' ? c.name.slice(0, 200) : '',
          status: typeof c.status === 'string' ? c.status.slice(0, 50) : 'unknown',
          conclusion: typeof c.conclusion === 'string' ? c.conclusion.slice(0, 50) : null,
          url: typeof c.html_url === 'string' ? c.html_url.slice(0, 2000) : null,
          app: checkRunApp(c.app),
          startedAt: isoOrNull(c.started_at),
          completedAt: isoOrNull(c.completed_at),
        });
      }
      if (list.length < PER_PAGE) {
        if (reportedTotal !== null && listed < reportedTotal) completeness = 'truncated';
        break;
      }
      if (reportedTotal !== null && listed >= reportedTotal) break;
    }
    return {
      status: summarizeCheckRead(runs, completeness),
      runs,
      headSha: sha,
      completeness,
      reportedTotal,
    };
  }

  /**
   * Compare API (`GET /repos/{o}/{r}/compare/{base}...{head}`), read page by page (100 commits
   * each) until the range or MAX_COMPARE_COMMITS is reached. Counts come from GitHub's first
   * page; a range that GitHub lists only partly is reported `truncated`, never as complete.
   */
  async compareCommits(
    owner: string,
    name: string,
    base: string,
    head: string,
  ): Promise<CommitComparison> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', base, SHA);
    check('sha', head, SHA);
    type Page = {
      status?: unknown;
      ahead_by?: unknown;
      behind_by?: unknown;
      total_commits?: unknown;
      merge_base_commit?: { sha?: unknown } | null;
      commits?: { sha?: unknown }[];
    };
    const PER_PAGE = 100;
    const path = `/repos/${enc(owner)}/${enc(name)}/compare/${base}...${head}`;
    const first = await this.call<Page>('GET', `${path}?per_page=${PER_PAGE}&page=1`);
    const status = first.status;
    const count = (v: unknown) =>
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
    const aheadBy = count(first.ahead_by);
    const behindBy = count(first.behind_by);
    const total = count(first.total_commits);
    if (
      (status !== 'ahead' &&
        status !== 'behind' &&
        status !== 'identical' &&
        status !== 'diverged') ||
      aheadBy === null ||
      behindBy === null ||
      total === null
    )
      throw new ProviderError('unexpected compare response', 502, true);
    const shas = (p: Page) =>
      (Array.isArray(p.commits) ? p.commits : []).flatMap((c) =>
        typeof c.sha === 'string' && SHA.test(c.sha) ? [{ sha: c.sha }] : [],
      );
    const commits = shas(first);
    let lastPage = commits.length;
    for (
      let page = 2;
      lastPage === PER_PAGE && commits.length < Math.min(total, MAX_COMPARE_COMMITS);
      page += 1
    ) {
      const next = shas(await this.call<Page>('GET', `${path}?per_page=${PER_PAGE}&page=${page}`));
      lastPage = next.length;
      commits.push(...next);
    }
    const listed = commits.slice(0, MAX_COMPARE_COMMITS);
    const mb = first.merge_base_commit?.sha;
    return {
      status,
      aheadBy,
      behindBy,
      mergeBaseSha: typeof mb === 'string' && SHA.test(mb) ? mb : null,
      commits: listed,
      truncated: listed.length < total,
    };
  }

  /**
   * GitHub Actions workflow runs for one commit (`GET /repos/{o}/{r}/actions/runs?head_sha=`),
   * newest first, paged (100 per page) within `budget` (ADR-0085). Each entry is the run's
   * latest attempt (`run_attempt`). The first page failing throws (the caller decides between
   * unavailable and an error); a later page failing, a repeated entry (the listing shifted), a
   * malformed page or entry, or the budget make the read partial with the reason. Only a complete
   * read says what the commit's runs are; an empty complete read is GitHub's real answer (for
   * example, Actions disabled or blocked by billing), never an assumption.
   */
  async listWorkflowRuns(
    owner: string,
    name: string,
    headSha: string,
    budget: WorkflowRunBudget = DEFAULT_WORKFLOW_RUN_BUDGET,
  ): Promise<WorkflowRunRead> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', headSha, SHA);
    const PER_PAGE = 100;
    const path = `/repos/${enc(owner)}/${enc(name)}/actions/runs?head_sha=${headSha}&per_page=${PER_PAGE}`;
    const text = (v: unknown) => (typeof v === 'string' ? v : null);
    const started = Date.now();
    const seen = new Set<string>();
    const runs: WorkflowRunInfo[] = [];
    let pages = 0;
    let total: number | null = null;
    let incomplete: string | null = null;
    read: for (let page = 1; ; page += 1) {
      if (page > budget.maxPages || (page > 1 && Date.now() - started >= budget.maxMillis)) {
        incomplete = `stopped after ${pages} page${pages === 1 ? '' : 's'} without reaching the end of the listing`;
        break;
      }
      let body: unknown;
      try {
        body = await this.call<unknown>('GET', `${path}&page=${page}`);
      } catch (e) {
        if (page === 1 || !(e instanceof ProviderError) || e.status === 401) throw e;
        incomplete = `page ${page} could not be read: ${e.message}`;
        break;
      }
      const list =
        body && typeof body === 'object'
          ? (body as { workflow_runs?: unknown }).workflow_runs
          : null;
      if (!Array.isArray(list)) {
        incomplete = `page ${page} had no workflow_runs list`;
        break;
      }
      const count = (body as { total_count?: unknown }).total_count;
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) total = count;
      pages = page;
      for (const raw of list as unknown[]) {
        const w = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
        const attempt = w.run_attempt;
        if (
          typeof w.id !== 'number' ||
          !Number.isSafeInteger(w.id) ||
          w.id <= 0 ||
          typeof w.head_sha !== 'string' ||
          typeof attempt !== 'number' ||
          !Number.isSafeInteger(attempt) ||
          attempt < 1 ||
          attempt > 1_000_000
        ) {
          incomplete = `page ${page} held a malformed run`;
          break read;
        }
        const key = `${w.id}:${attempt}`;
        if (seen.has(key)) {
          incomplete = `run ${w.id} appeared on two pages (the listing shifted while it was read)`;
          break read;
        }
        seen.add(key);
        if (w.head_sha !== headSha) continue;
        runs.push({
          id: String(w.id),
          attempt,
          name: text(w.name),
          headSha: w.head_sha,
          status: text(w.status) ?? 'queued',
          conclusion: text(w.conclusion),
          url: text(w.html_url),
          startedAt: isoOrNull(w.run_started_at),
          updatedAt: isoOrNull(w.updated_at),
        });
      }
      if (list.length < PER_PAGE || (total !== null && seen.size >= total)) break;
    }
    return { runs, pages, complete: incomplete === null, incomplete };
  }

  /**
   * One attempt of a workflow run (`GET /repos/{o}/{r}/actions/runs/{id}/attempts/{n}`, ADR-0091):
   * GitHub's listing shows only a run's latest attempt, so earlier ones are read one by one. The
   * answer is accepted only for exactly the asked repository, run, attempt and revision; anything
   * else is a mismatch, never another attempt's result. HTTP failures throw (404: no such attempt).
   */
  async getWorkflowRunAttempt(
    owner: string,
    name: string,
    runId: string,
    attempt: number,
    headSha: string,
  ): Promise<WorkflowRunAttemptRead> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', headSha, SHA);
    if (!/^[1-9][0-9]{0,18}$/.test(runId) || !Number.isSafeInteger(Number(runId)))
      throw new Error('invalid run id');
    if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > 1_000_000)
      throw new Error('invalid run attempt');
    const body = await this.call<unknown>(
      'GET',
      `/repos/${enc(owner)}/${enc(name)}/actions/runs/${runId}/attempts/${attempt}`,
    );
    const w = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const text = (v: unknown) => (typeof v === 'string' ? v : null);
    if (typeof w.id !== 'number' || String(w.id) !== runId)
      return { mismatch: `GitHub answered for run ${String(w.id ?? 'unknown')}, not run ${runId}` };
    if (w.run_attempt !== attempt)
      return {
        mismatch: `GitHub answered with attempt ${String(w.run_attempt ?? 'unknown')}, not attempt ${attempt}`,
      };
    if (w.head_sha !== headSha)
      return {
        mismatch: `the attempt ran on ${typeof w.head_sha === 'string' ? w.head_sha.slice(0, 40) : 'an unknown revision'}, not ${headSha}`,
      };
    const repo = (w.repository && typeof w.repository === 'object' ? w.repository : {}) as {
      full_name?: unknown;
    };
    if (
      typeof repo.full_name !== 'string' ||
      repo.full_name.toLowerCase() !== `${owner}/${name}`.toLowerCase()
    )
      return {
        mismatch: `the attempt belongs to ${typeof repo.full_name === 'string' ? repo.full_name.slice(0, 200) : 'an unnamed repository'}, not ${owner}/${name}`,
      };
    return {
      run: {
        id: runId,
        attempt,
        name: text(w.name),
        headSha,
        status: text(w.status) ?? 'queued',
        conclusion: text(w.conclusion),
        url: text(w.html_url),
        startedAt: isoOrNull(w.run_started_at),
        updatedAt: isoOrNull(w.updated_at),
      },
    };
  }

  /**
   * Open Dependabot alerts of a repository (`GET /repos/{o}/{r}/dependabot/alerts?state=open`),
   * following the Link header's `rel="next"` (100 per page) up to `maxPages`. A read is
   * `complete` only when the last page had no next link; a later page that fails, a next link to
   * another host, or the page cap make it partial (with the reason), so callers never treat a
   * truncated list as "everything else is closed". GitHub answers 403/404 on the first page when
   * Dependabot alerts are disabled or unreadable: that is thrown as a ProviderError for the caller
   * to record as "not enabled", never as an empty list.
   */
  async listDependabotAlerts(
    owner: string,
    name: string,
    maxPages = 50,
  ): Promise<DependabotAlertRead> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    type Raw = {
      number: number;
      state: string;
      html_url?: string | null;
      dependency?: { package?: { ecosystem?: string; name?: string }; manifest_path?: string };
      security_advisory?: { ghsa_id?: string; summary?: string; severity?: string };
      security_vulnerability?: { severity?: string; vulnerable_version_range?: string };
    };
    const alerts: DependabotAlertInfo[] = [];
    let path: string | null =
      `/repos/${enc(owner)}/${enc(name)}/dependabot/alerts?state=open&per_page=100`;
    let pages = 0;
    let incomplete: string | null = null;
    while (path) {
      if (pages >= maxPages) {
        incomplete = `stopped after ${maxPages} pages`;
        break;
      }
      let r: { data: Raw[]; next: string | null };
      try {
        r = await this.page<Raw[]>(path);
      } catch (e) {
        if (pages === 0) throw e;
        incomplete = `page ${pages + 1} failed: ${(e as Error).message}`;
        break;
      }
      pages += 1;
      if (!Array.isArray(r.data)) {
        incomplete = `page ${pages} was not a list`;
        break;
      }
      for (const a of r.data)
        if (typeof a.number === 'number' && a.state === 'open')
          alerts.push({
            number: a.number,
            url: a.html_url ?? null,
            ghsaId: a.security_advisory?.ghsa_id ?? null,
            summary: a.security_advisory?.summary ?? null,
            severity: a.security_vulnerability?.severity ?? a.security_advisory?.severity ?? null,
            ecosystem: a.dependency?.package?.ecosystem ?? null,
            packageName: a.dependency?.package?.name ?? null,
            manifestPath: a.dependency?.manifest_path ?? null,
            vulnerableRange: a.security_vulnerability?.vulnerable_version_range ?? null,
          });
      if (r.next === FOREIGN_LINK) {
        incomplete = 'the next-page link does not point at the GitHub API';
        break;
      }
      path = r.next;
    }
    return { alerts, pages, complete: incomplete === null, incomplete };
  }

  /**
   * Records a deployment of exactly `sha` (`POST /repos/{o}/{r}/deployments`). No auto-merge; the
   * commit status checks GitHub requires by default still apply. A 409 (failed required checks)
   * or a 202 without a deployment is a ProviderConflict.
   */
  async createDeployment(
    owner: string,
    name: string,
    input: {
      sha: string;
      environment: string;
      description: string;
      payload: Record<string, string>;
      productionEnvironment: boolean;
    },
  ): Promise<ProviderDeployment> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', input.sha, SHA);
    check('environment', input.environment, NAME);
    try {
      const d = await this.call<{
        id?: number;
        sha?: string;
        environment?: string;
        url?: string;
        created_at?: string;
        message?: string;
      }>('POST', `/repos/${enc(owner)}/${enc(name)}/deployments`, {
        ref: input.sha,
        environment: input.environment,
        description: input.description.slice(0, 140),
        payload: input.payload,
        auto_merge: false,
        production_environment: input.productionEnvironment,
        transient_environment: false,
      });
      if (typeof d.id !== 'number' || d.sha !== input.sha)
        throw new ProviderConflict(
          `GitHub did not create the deployment${d.message ? `: ${d.message.slice(0, 200)}` : ''}`,
          202,
        );
      return {
        id: String(d.id),
        sha: d.sha,
        environment: d.environment ?? input.environment,
        url: d.url ?? '',
        createdAt: d.created_at ?? new Date().toISOString(),
      };
    } catch (e) {
      if (e instanceof ProviderError && !(e instanceof ProviderConflict) && e.status === 409)
        throw new ProviderConflict(e.message, e.status);
      throw e;
    }
  }

  /**
   * Looks for the GitHub deployment an earlier promotion attempt created for one platform
   * deployment (for example when its create response was lost), so a retry never creates a
   * second one (ADR-0078). Reads `GET /repos/{o}/{r}/deployments?sha=&environment=` page by page
   * (100 each, newest first) within `budget`, as ADR-0071 reads check runs:
   * - `found`: every page was read and exactly one deployment carries the platform id, at this
   *   repository, environment, revision and artifact digest; only this may be adopted;
   * - `candidate`: one such deployment was read but a later page was not (ADR-0084): another
   *   may carry the id, so it is neither adopted nor is anything created;
   * - `absent`: every page was read (the last one was short) and none carries the id; only this
   *   permits a create;
   * - `inconclusive`: a page failed or was malformed, the budget ran out, or a deployment
   *   appeared on two pages (the list shifted, so another may have been skipped);
   * - `conflict`: a deployment read carries the id but does not match exactly (another
   *   repository, environment, revision or digest), or more than one does (decided by the pages
   *   read, complete or not: those records exist); someone has to reconcile them.
   * Bad credentials (401) still throw.
   */
  async findPlatformDeployment(
    owner: string,
    name: string,
    want: { sha: string; environment: string; platformId: string; artifactDigest: string },
    budget: DeploymentLookupBudget = DEFAULT_DEPLOYMENT_LOOKUP_BUDGET,
  ): Promise<DeploymentLookup> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    check('sha', want.sha, SHA);
    check('environment', want.environment, NAME);
    type Raw = {
      id?: unknown;
      sha?: unknown;
      environment?: unknown;
      url?: unknown;
      repository_url?: unknown;
      created_at?: unknown;
      payload?: unknown;
    };
    const PER_PAGE = 100;
    const path = `/repos/${enc(owner)}/${enc(name)}/deployments?sha=${want.sha}&environment=${enc(want.environment)}&per_page=${PER_PAGE}`;
    const repoPath = `/repos/${owner}/${name}`.toLowerCase();
    const payloadOf = (p: unknown): Record<string, unknown> => {
      if (typeof p === 'string')
        try {
          const j: unknown = JSON.parse(p);
          return j && typeof j === 'object' ? (j as Record<string, unknown>) : {};
        } catch {
          return {};
        }
      return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
    };
    const sameRepo = (u: unknown) => {
      if (typeof u !== 'string') return true; // not reported: the listing is this repository's
      try {
        const p = new URL(u).pathname.toLowerCase();
        return p === repoPath || p.startsWith(`${repoPath}/`);
      } catch {
        return false;
      }
    };
    const started = Date.now();
    const seen = new Set<string>();
    const matches: (ProviderDeployment & { mismatch: string | null })[] = [];
    let pages = 0;
    let incomplete: string | null = null;
    read: for (let page = 1; ; page += 1) {
      if (page > budget.maxPages || (page > 1 && Date.now() - started >= budget.maxMillis)) {
        incomplete = `stopped after ${pages} page${pages === 1 ? '' : 's'} without reaching the end of the listing`;
        break;
      }
      let list: unknown;
      try {
        list = await this.call<unknown>('GET', `${path}&page=${page}`);
      } catch (e) {
        if (!(e instanceof ProviderError) || e.status === 401) throw e;
        incomplete = `page ${page} failed: ${e.message}`;
        break;
      }
      if (!Array.isArray(list)) {
        incomplete = `page ${page} was not a list`;
        break;
      }
      pages = page;
      for (const d of list as Raw[]) {
        if (!d || typeof d !== 'object' || typeof d.id !== 'number') {
          incomplete = `page ${page} held a malformed entry`;
          break read;
        }
        const id = String(d.id);
        if (seen.has(id)) {
          incomplete = `deployment ${id} appeared on two pages (the listing shifted while it was read)`;
          break read;
        }
        seen.add(id);
        const payload = payloadOf(d.payload);
        if (payload.aicosDeploymentId !== want.platformId) continue;
        const mismatch = !sameRepo(d.repository_url ?? d.url)
          ? 'another repository'
          : d.environment !== want.environment
            ? `environment ${String(d.environment).slice(0, 50)}`
            : d.sha !== want.sha
              ? `revision ${String(d.sha).slice(0, 12)}`
              : payload.artifactDigest !== want.artifactDigest
                ? `artifact ${String(payload.artifactDigest).slice(0, 19)}`
                : null;
        matches.push({
          id,
          sha: typeof d.sha === 'string' ? d.sha : '',
          environment: typeof d.environment === 'string' ? d.environment : '',
          url: typeof d.url === 'string' ? d.url : '',
          createdAt: typeof d.created_at === 'string' ? d.created_at : '',
          mismatch,
        });
      }
      if (list.length < PER_PAGE) break;
    }
    // A conflict already seen decides even when the rest could not be read; absence and a
    // unique match both need the complete listing (ADR-0084).
    if (matches.length === 0)
      return incomplete
        ? { outcome: 'inconclusive', pages, reason: incomplete }
        : { outcome: 'absent', pages };
    const bad = matches.find((m) => m.mismatch);
    if (bad)
      return {
        outcome: 'conflict',
        pages,
        ids: matches.map((m) => m.id),
        reason: `GitHub deployment ${bad.id} names this platform deployment but records ${bad.mismatch}`,
      };
    if (matches.length > 1)
      return {
        outcome: 'conflict',
        pages,
        ids: matches.map((m) => m.id),
        reason: `GitHub holds ${matches.length} deployments for this platform deployment (${matches.map((m) => m.id).join(', ')})`,
      };
    const m = matches[0] as ProviderDeployment;
    if (incomplete) return { outcome: 'candidate', pages, reason: incomplete, candidateId: m.id };
    const deployment = {
      id: m.id,
      sha: m.sha,
      environment: m.environment,
      url: m.url,
      createdAt: m.createdAt,
    };
    return { outcome: 'found', pages, deployment };
  }

  /** Adds a status to a deployment (`POST /repos/{o}/{r}/deployments/{id}/statuses`). */
  async createDeploymentStatus(
    owner: string,
    name: string,
    deploymentId: string,
    input: {
      state: 'in_progress' | 'success' | 'failure' | 'error' | 'queued' | 'pending' | 'inactive';
      description?: string;
      environmentUrl?: string;
      logUrl?: string;
    },
  ): Promise<ProviderDeploymentStatus> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    if (!/^\d{1,20}$/.test(deploymentId))
      throw new ProviderError('invalid deployment id', 400, false);
    const s = await this.call<{
      id: number;
      state: string;
      description?: string | null;
      environment_url?: string | null;
      log_url?: string | null;
      created_at: string;
    }>('POST', `/repos/${enc(owner)}/${enc(name)}/deployments/${deploymentId}/statuses`, {
      state: input.state,
      ...(input.description ? { description: input.description.slice(0, 140) } : {}),
      ...(input.environmentUrl ? { environment_url: input.environmentUrl } : {}),
      ...(input.logUrl ? { log_url: input.logUrl } : {}),
      auto_inactive: false,
    });
    return {
      id: String(s.id),
      state: s.state,
      description: s.description ?? null,
      environmentUrl: s.environment_url ?? null,
      logUrl: s.log_url ?? null,
      createdAt: s.created_at,
    };
  }

  /** Statuses of a deployment, newest first (`GET …/deployments/{id}/statuses`). */
  async listDeploymentStatuses(
    owner: string,
    name: string,
    deploymentId: string,
  ): Promise<ProviderDeploymentStatus[]> {
    check('owner', owner, NAME);
    check('repository', name, NAME);
    if (!/^\d{1,20}$/.test(deploymentId))
      throw new ProviderError('invalid deployment id', 400, false);
    const list = await this.call<
      {
        id: number;
        state: string;
        description?: string | null;
        environment_url?: string | null;
        log_url?: string | null;
        created_at: string;
      }[]
    >('GET', `/repos/${enc(owner)}/${enc(name)}/deployments/${deploymentId}/statuses?per_page=30`);
    return list
      .map((s) => ({
        id: String(s.id),
        state: s.state,
        description: s.description ?? null,
        environmentUrl: s.environment_url ?? null,
        logUrl: s.log_url ?? null,
        createdAt: s.created_at,
      }))
      .sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || Number(b.id) - Number(a.id),
      );
  }
}

type RawIssue = {
  number?: unknown;
  html_url?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  labels?: unknown;
  updated_at?: unknown;
  pull_request?: unknown;
};

/** A GitHub issue as a tracker item; a pull request (same number space) is refused. */
function toIssue(r: RawIssue): TrackerItem {
  if (r.pull_request !== undefined && r.pull_request !== null)
    throw new ProviderError('the number names a pull request, not an issue', 422, false);
  if (
    typeof r.number !== 'number' ||
    typeof r.html_url !== 'string' ||
    typeof r.title !== 'string' ||
    (r.state !== 'open' && r.state !== 'closed') ||
    typeof r.updated_at !== 'string' ||
    Number.isNaN(Date.parse(r.updated_at))
  )
    throw new ProviderError('GitHub returned an unexpected issue shape', 502, false);
  return {
    number: r.number,
    url: r.html_url,
    title: r.title,
    body: typeof r.body === 'string' ? r.body : '',
    state: r.state,
    labels: Array.isArray(r.labels)
      ? r.labels.flatMap((l: unknown) =>
          typeof l === 'string'
            ? [l]
            : l && typeof (l as { name?: unknown }).name === 'string'
              ? [(l as { name: string }).name]
              : [],
        )
      : [],
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/**
 * GitHub Issues as a TrackerService (`/repos/{o}/{r}/issues`, API version 2022-11-28). Labels the
 * platform sets that do not exist yet are created by GitHub on write.
 */
export class GitHubIssuesTracker implements TrackerService {
  readonly provider = 'github_issues';

  /** Uses the repository adapter's HTTP client (token, base URL, timeouts, error mapping). */
  constructor(private readonly github: GitHubRepositoryService) {}

  private gh() {
    return this.github;
  }

  private path(where: TrackerContainer, number?: number) {
    check('owner', where.owner, NAME);
    check('repository', where.name, NAME);
    if (number !== undefined && (!Number.isInteger(number) || number <= 0))
      throw new ProviderError('invalid issue number', 400, false);
    return `/repos/${enc(where.owner)}/${enc(where.name)}/issues${number === undefined ? '' : `/${number}`}`;
  }

  async getItem(where: TrackerContainer, number: number): Promise<TrackerItem> {
    return toIssue(await this.gh().request<RawIssue>('GET', this.path(where, number)));
  }

  async createItem(
    where: TrackerContainer,
    item: Pick<TrackerItemWrite, 'title' | 'body' | 'labels'>,
  ): Promise<TrackerItem> {
    return toIssue(
      await this.gh().request<RawIssue>('POST', this.path(where), {
        title: item.title,
        body: item.body,
        labels: item.labels,
      }),
    );
  }

  async updateItem(
    where: TrackerContainer,
    number: number,
    item: TrackerItemWrite,
  ): Promise<TrackerItem> {
    return toIssue(
      await this.gh().request<RawIssue>('PATCH', this.path(where, number), {
        title: item.title,
        body: item.body,
        state: item.state,
        ...(item.state === 'closed' && item.stateReason ? { state_reason: item.stateReason } : {}),
        labels: item.labels,
      }),
    );
  }
}
