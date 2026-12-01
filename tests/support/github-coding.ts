import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PullRequestInfo, RepositoryService } from '@aicos/integrations';
import { git } from './git.js';
import { githubTransport } from './github-tls.js';
import { repoStandIn, type RepoStandIn } from './repo-stand-in.js';

const owner = 'aicos-local-fixture';
const name = 'orders';
const fullName = owner + '/' + name;
const token = 'local-only-coding-browser-fixture';

function pullResponse(pull: PullRequestInfo, repo: RepoStandIn) {
  const identity = { full_name: fullName };
  return {
    number: pull.number,
    html_url: pull.url,
    state: pull.state,
    merged_at: pull.mergedAt,
    merge_commit_sha: pull.mergeCommitSha,
    head: { ref: pull.headBranch, sha: pull.headSha, repo: identity },
    base: {
      ref: pull.baseBranch,
      sha: git(repo.dir, 'rev-parse', pull.baseBranch),
      repo: identity,
    },
  };
}

async function requestBody<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

// Implement only the provider endpoints used by the coding journey. An unexpected call receives
// an error locally. Branches, tree reads, archive bodies, blobs and commits all come from Git.
async function serve(
  repo: RepoStandIn,
  service: RepositoryService,
  refreshedHeads: Set<string>,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const json = (value: unknown, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  };
  if (req.headers.authorization !== 'Bearer ' + token)
    return json({ message: 'Unauthorized' }, 401);
  const url = new URL(req.url ?? '/', 'https://api.github.com');
  const path = decodeURIComponent(url.pathname);
  if (req.method === 'GET' && path === '/user') return json({ login: owner, id: 1 });
  const base = '/repos/' + fullName;
  if (req.method === 'GET' && path === base)
    return json({
      id: 1,
      owner: { login: owner },
      name,
      full_name: fullName,
      default_branch: 'main',
      private: true,
    });
  if (!path.startsWith(base + '/')) return json({ message: 'Unknown repository' }, 404);
  const route = path.slice(base.length);
  const get = req.method === 'GET';
  const post = req.method === 'POST';
  const last = route.split('/').at(-1)!;
  const isSha = /^[0-9a-f]{40}$/.test(last);
  const runGit = (...args: string[]) => git(repo.dir, ...args);
  if (get && route.startsWith('/git/ref/heads/')) {
    const branch = route.slice('/git/ref/heads/'.length);
    const commit = await service.getBranchCommit(owner, name, branch);
    return commit
      ? json({ ref: 'refs/heads/' + branch, object: { type: 'commit', sha: commit.sha } })
      : json({ message: 'Not Found' }, 404);
  }
  if (get && isSha && route === '/tarball/' + last) {
    const bytes = await service.downloadTarball(owner, name, last);
    res.writeHead(200, { 'content-type': 'application/gzip' }).end(Buffer.from(bytes));
    return;
  }
  if (get && isSha && route === '/git/commits/' + last) {
    const parents = runGit('rev-list', '--parents', '-1', last)
      .split(' ')
      .slice(1)
      .map((sha) => ({ sha }));
    return json({ sha: last, tree: { sha: runGit('rev-parse', last + '^{tree}') }, parents });
  }
  if (get && isSha && route === '/git/trees/' + last) {
    const tree = runGit('ls-tree', '-r', '-t', '-z', last)
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        const [mode, type, sha] = line.slice(0, tab).split(' ');
        return { path: line.slice(tab + 1), mode, type, sha };
      });
    return json({ sha: last, truncated: false, tree });
  }
  if (post && route === '/git/trees') {
    const body = await requestBody<{
      base_tree: string;
      tree: { path: string; sha?: null; content: string }[];
    }>(req);
    if (!/^[0-9a-f]{40}$/.test(body.base_tree)) return json({ message: 'Invalid base tree' }, 422);
    const changes = body.tree.map((entry) => ({
      path: entry.path,
      content: entry.sha === null ? null : entry.content,
    }));
    return json({ sha: await service.treeWithChanges(owner, name, body.base_tree, changes) }, 201);
  }
  if (post && route === '/git/commits') {
    const { tree, parents, message } = await requestBody<{
      tree: string;
      parents: [string];
      message: string;
    }>(req);
    if (![tree, parents[0]].every((sha) => /^[0-9a-f]{40}$/.test(sha)))
      return json({ message: 'Invalid commit' }, 422);
    return json({ sha: runGit('commit-tree', tree, '-p', parents[0], '-m', message) }, 201);
  }
  if (post && route === '/git/refs') {
    const { ref, sha } = await requestBody<{ ref: string; sha: string }>(req);
    if (!ref.startsWith('refs/heads/') || ref === 'refs/heads/main' || !/^[0-9a-f]{40}$/.test(sha))
      return json({ message: 'Invalid branch' }, 422);
    runGit('check-ref-format', ref);
    runGit('update-ref', ref, sha, '0'.repeat(40));
    return json({ ref, object: { type: 'commit', sha } }, 201);
  }
  if (post && route === '/pulls') {
    const body = await requestBody<Parameters<RepositoryService['openPullRequest']>[2]>(req);
    return json(pullResponse(await service.openPullRequest(owner, name, body), repo), 201);
  }
  if (get && route === '/pulls') {
    const branch = url.searchParams.get('head');
    return json(
      repo.pulls
        .filter((p) => !branch || branch === owner + ':' + p.headBranch)
        .map((p) => pullResponse(p, repo)),
    );
  }
  if (get && /^\/pulls\/\d+$/.test(route))
    return json(pullResponse(await service.getPullRequest(owner, name, Number(last)), repo));
  const checkRead = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(route);
  if (get && checkRead) {
    refreshedHeads.add(checkRead[1]!);
    return json({ total_count: 0, check_runs: [] });
  }
  if (get && route === '/actions/runs') return json({ total_count: 0, workflow_runs: [] });
  return json({ message: 'Unknown local GitHub endpoint' }, 404);
}

export async function codingGitHubFixture() {
  const repo = repoStandIn(owner, name, {
    'README.md': 'Local commerce service. JavaScript ESM source and node --test.\n',
    'package.json': JSON.stringify({ name, type: 'module', scripts: { test: 'node --test' } }),
    'src/orders.js': 'export const orders = [];\n',
    'test/orders.test.js':
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport {orders} from '../src/orders.js';\ntest('orders start empty',()=>assert.equal(orders.length,0));\n",
  });
  const service = repo.service(token);
  const refreshedHeads = new Set<string>();
  try {
    const transport = await githubTransport((req, res) => {
      serve(repo, service, refreshedHeads, req, res).catch(() => res.writeHead(422).end());
    });
    return {
      repo,
      refreshedHeads,
      env: {
        ...transport.env,
        HTTPS_PROXY: transport.env.https_proxy,
        NO_PROXY: transport.env.no_proxy,
        GITHUB_TOKEN: token,
        AICOS_DEMO_REPO: fullName,
        SHARED_SECRET_REFS: 'env:GITHUB_TOKEN',
      },
      async close() {
        try {
          await transport.close();
        } finally {
          repo.remove();
        }
      },
    };
  } catch (error) {
    repo.remove();
    throw error;
  }
}
