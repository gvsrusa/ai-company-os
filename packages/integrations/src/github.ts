import {
  MAX_REPOSITORY_FILE_BYTES,
  repositoryPathProblem,
  summarizeChecks,
  type ChecksSummary,
  type CommitAuthor,
  type FileChange,
  type MergeResult,
  type PullRequestInfo,
  type RepositoryCapability,
  type RepositoryFile,
  type RepositoryInfo,
  type RepositoryService,
} from './repository-service.js';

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

function check(kind: string, value: string, re: RegExp) {
  if (!re.test(value) || value.includes('..'))
    throw new ProviderError(`invalid ${kind}`, 400, false);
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
    return ['read', 'branch', 'commit', 'pull_request', 'checks', 'webhooks'];
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    accept = 'application/vnd.github+json',
  ): Promise<T> {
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
    if (accept.includes('json')) return (await res.json()) as T;
    return new Uint8Array(await res.arrayBuffer()) as T;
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
        `${base}/git/ref/heads/${branch.split('/').map(enc).join('/')}`,
      );
      return { sha: existing.object.sha };
    } catch (e) {
      if (!(e instanceof ProviderError) || e.status !== 404) throw e;
    }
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
    const commit = await this.call<{ sha: string }>('POST', `${base}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [baseSha],
      ...(author ? { author: { name: author.name, email: author.email } } : {}),
    });
    await this.call('POST', `${base}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
    return { sha: commit.sha };
  }

  private toPr(p: {
    number: number;
    html_url: string;
    state: string;
    merged_at: string | null;
    head: { ref: string; sha: string };
    base: { ref: string };
  }): PullRequestInfo {
    return {
      number: p.number,
      url: p.html_url,
      state: p.merged_at ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      headBranch: p.head.ref,
      headSha: p.head.sha,
      baseBranch: p.base.ref,
      mergedAt: p.merged_at,
    };
  }

  async openPullRequest(
    owner: string,
    name: string,
    input: { head: string; base: string; title: string; body: string },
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

  async getChecks(owner: string, name: string, sha: string): Promise<ChecksSummary> {
    check('sha', sha, SHA);
    const r = await this.call<{
      check_runs: {
        name: string;
        status: string;
        conclusion: string | null;
        html_url: string | null;
      }[];
    }>('GET', `/repos/${enc(owner)}/${enc(name)}/commits/${sha}/check-runs?per_page=100`);
    const runs = r.check_runs.map((c) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      url: c.html_url,
    }));
    return { status: summarizeChecks(runs), runs };
  }
}
