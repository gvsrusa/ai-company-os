import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { ProviderError } from './github.js';
import {
  MAX_REPOSITORY_FILE_BYTES,
  repositoryPathProblem,
  type ChecksSummary,
  type MergeResult,
  type PullRequestInfo,
  type RepositoryCapability,
  type RepositoryFile,
  type RepositoryInfo,
  type RepositoryService,
} from './repository-service.js';

/** Owner and repository names: the same shape the catalog stores for every provider. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 10_000;

/**
 * Parses a local repository URL `file://<root>/<owner>/<name>[.git]` against the configured
 * root. Returns owner and name, or null when the URL is not a direct `<owner>/<name>` child of
 * the root. (Whether the directory exists is checked on verify, not here.)
 */
export function parseLocalRepositoryUrl(
  url: string,
  root: string,
): { owner: string; name: string } | null {
  if (!url.startsWith('file:///')) return null;
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
  const base = root.replace(/\/+$/, '');
  if (!isAbsolute(base) || !path.startsWith(`${base}/`)) return null;
  const rest = path
    .slice(base.length + 1)
    .replace(/\/+$/, '')
    .split('/');
  if (rest.length !== 2) return null;
  const [owner, raw] = rest as [string, string];
  const name = raw.endsWith('.git') ? raw.slice(0, -4) : raw;
  if (!OWNER.test(owner) || !NAME.test(name) || name === '.' || name.includes('..')) return null;
  return { owner, name };
}

/**
 * Read-only RepositoryService over local git repositories (PRD INT-003 second adapter; ADR-0037),
 * using the real `git` CLI. Repositories live at `<root>/<owner>/<name>` or `.git`; nothing
 * outside the configured root is ever read: names are validated, and the resolved real path
 * (symlinks followed) must stay under the root's real path.
 *
 * Capability `read` only. Writing operations (branches, commits, pull requests, checks, merges)
 * are not offered: callers check `capabilities()` first, and calling them is a ProviderError 501.
 */
export class LocalGitRepositoryService implements RepositoryService {
  readonly provider = 'local_git';
  private readonly root: string;

  constructor(root: string) {
    if (!isAbsolute(root)) throw new Error('LOCAL_GIT_ROOT must be an absolute path');
    this.root = realpathSync(root);
  }

  capabilities(): RepositoryCapability[] {
    return ['read'];
  }

  /** Resolves `<root>/<owner>/<name>(.git)` to its real path; 404 when absent or outside. */
  private repoPath(owner: string, name: string): string {
    if (!OWNER.test(owner) || !NAME.test(name) || name.includes('..'))
      throw new ProviderError('invalid repository name', 400, false);
    for (const candidate of [join(this.root, owner, name), join(this.root, owner, `${name}.git`)]) {
      let real: string;
      try {
        real = realpathSync(candidate);
        if (!statSync(real).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!real.startsWith(`${this.root}${sep}`))
        throw new ProviderError('repository is outside the local git root', 404, false);
      return real;
    }
    throw new ProviderError('repository not found', 404, false);
  }

  private git(cwd: string, args: string[], maxBuffer = 64 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        ['-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-C', cwd, ...args],
        {
          encoding: 'buffer',
          maxBuffer,
          timeout: TIMEOUT_MS,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            LC_ALL: 'C',
          },
        },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
          if (
            /not a git repository|does not exist|exists on disk, but not in|invalid object name|bad revision|unknown revision|Not a valid object name|path .* does not exist/i.test(
              text,
            )
          )
            return reject(new ProviderError('not found in the local repository', 404, false));
          if ((err as { killed?: boolean }).killed)
            return reject(new ProviderError('local git timed out', 0, true));
          reject(new ProviderError(`local git failed: ${text.trim().slice(0, 200)}`, 500, false));
        },
      );
    });
  }

  private async out(cwd: string, args: string[]): Promise<string> {
    return (await this.git(cwd, args)).toString('utf8').trim();
  }

  whoAmI() {
    return Promise.resolve({ login: 'local', scopes: [] as string[] });
  }

  async getRepository(owner: string, name: string): Promise<RepositoryInfo> {
    const path = this.repoPath(owner, name);
    // The default branch is what HEAD points at (bare or working repository alike).
    const ref = await this.out(path, ['symbolic-ref', '-q', 'HEAD']).catch(() => '');
    const m = /^refs\/heads\/(.+)$/.exec(ref);
    if (!m?.[1] || !BRANCH.test(m[1]))
      throw new ProviderError('repository has no default branch', 404, false);
    const headSha = await this.out(path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!SHA.test(headSha)) throw new ProviderError('repository has no commits', 404, false);
    return {
      providerRepoId: `local:${owner}/${name}`,
      owner,
      name,
      defaultBranch: m[1],
      visibility: 'private',
      headSha,
    };
  }

  async getFile(owner: string, name: string, path: string, ref?: string): Promise<RepositoryFile> {
    const problem = repositoryPathProblem(path);
    if (problem) throw new ProviderError(`invalid path: ${problem}`, 400, false);
    if (ref !== undefined && !SHA.test(ref) && (!BRANCH.test(ref) || ref.includes('..')))
      throw new ProviderError('invalid ref', 400, false);
    const repo = this.repoPath(owner, name);
    const rev = ref
      ? SHA.test(ref)
        ? ref
        : `refs/heads/${ref}`
      : (await this.getRepository(owner, name)).headSha;
    const object = `${rev}:${path}`;
    const type = await this.out(repo, ['cat-file', '-t', object]);
    if (type !== 'blob') throw new ProviderError('not a file', 404, false);
    const size = Number(await this.out(repo, ['cat-file', '-s', object]));
    if (!Number.isSafeInteger(size)) throw new ProviderError('unreadable file size', 500, false);
    if (size > MAX_REPOSITORY_FILE_BYTES) throw new ProviderError('file exceeds 1 MB', 413, false);
    const blobSha = await this.out(repo, ['rev-parse', '--verify', object]);
    const content = await this.git(repo, ['cat-file', 'blob', blobSha], size + 1024);
    return { path, ref: ref ?? rev, blobSha, size, content: new Uint8Array(content) };
  }

  async downloadTarball(owner: string, name: string, ref: string): Promise<Uint8Array> {
    if (!SHA.test(ref)) throw new ProviderError('invalid ref', 400, false);
    const repo = this.repoPath(owner, name);
    return new Uint8Array(
      await this.git(repo, ['archive', '--format=tar.gz', ref], 256 * 1024 * 1024),
    );
  }

  private unsupported(): ProviderError {
    return new ProviderError(
      'not supported by the local git adapter (capability: read)',
      501,
      false,
    );
  }

  commitToNewBranch(): Promise<{ sha: string }> {
    return Promise.reject(this.unsupported());
  }
  openPullRequest(): Promise<PullRequestInfo> {
    return Promise.reject(this.unsupported());
  }
  findPullRequest(): Promise<PullRequestInfo | null> {
    return Promise.reject(this.unsupported());
  }
  getPullRequest(): Promise<PullRequestInfo> {
    return Promise.reject(this.unsupported());
  }
  getChecks(): Promise<ChecksSummary> {
    return Promise.reject(this.unsupported());
  }
  mergePullRequest(): Promise<MergeResult> {
    return Promise.reject(this.unsupported());
  }
}
