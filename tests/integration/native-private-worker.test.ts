import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { codingGitHubFixture } from '../support/github-coding.js';
import {
  initialState,
  nextState,
  compactManifest,
  contentSha,
} from '../../apps/worker/src/working-copy.js';
import {
  PoolPrepared,
  PoolPublished,
  PoolWorkspaceToolResult,
  PoolModelOutcome,
} from '../../apps/worker/src/pool-contract.js';
import { PoolBaselineResult } from '../../apps/worker/src/pool-baseline.js';

type Job = {
  jobId: string;
  leaseId: string;
  kind: string;
  input: object;
  attempt: number;
  leaseExpiresAt: string;
};

// The process has no database or Temporal credentials. The platform fixture supplies one
// outbound lease at a time. GitHub HTTPS is intercepted by a local TLS proxy backed by Git.
it('executes every native private job, rebuilds a lost working copy and recovers its verified PR', async () => {
  const git = await codingGitHubFixture();
  const tmp = await mkdtemp(path.join(tmpdir(), 'aicos-native-pool-'));
  const tenantId = randomUUID(),
    runId = randomUUID(),
    poolId = randomUUID();
  const token = 'aicos_pool_' + 'A'.repeat(43);
  let available: Job | undefined;
  let waiting: ServerResponse | undefined;
  let resolve: ((value: unknown) => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  let revoked = false;
  function dispatch() {
    if (waiting && available) {
      waiting.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(available));
      waiting = undefined;
      available = undefined;
    }
  }
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token || revoked) {
      res.writeHead(401).end();
      return;
    }
    if (req.url?.endsWith('/heartbeat')) {
      res.end(
        JSON.stringify({ poolId, tenantId, taskQueue: 'pool-' + poolId, offlineAfterSeconds: 90 }),
      );
      return;
    }
    if (req.url?.endsWith('/lease')) {
      waiting = res;
      res.once('close', () => {
        if (waiting === res) waiting = undefined;
      });
      dispatch();
      return;
    }
    const parts: Buffer[] = [];
    for await (const piece of req) parts.push(Buffer.from(piece));
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    res.writeHead(204).end();
    if (req.url?.endsWith('/result')) resolve?.(body.result);
    else if (req.url?.endsWith('/fail')) reject?.(new Error(body.errorType + ' ' + body.message));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing socket');
  const child = spawn(
    process.env.AICOS_PRIVATE_WORKER_BIN ?? path.resolve('target/debug/aicos-private-worker'),
    [],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmp,
        PRIVATE_POOL_STATE_DIR: path.join(tmp, 'state'),
        NODE_ENV: 'test',
        POOL_CONCURRENCY: '1',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
        PRIVATE_POOL_TOKEN: token,
        // This fake control plane predates installation identity (ADR-0195): shared token.
        PRIVATE_POOL_IDENTITY: 'shared',
        AICOS_API_URL: 'http://127.0.0.1:' + address.port,
        AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:native pool answer',
        ...git.env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let output = '';
  child.stderr.on('data', (b) => (output += String(b)));
  const exited = once(child, 'exit');
  const send = async (kind: string, input: object): Promise<unknown> => {
    const reply = new Promise((done, fail) => {
      resolve = done;
      reject = (error) =>
        fail(new Error(kind + ' ' + ('name' in input ? input.name : '') + ': ' + error.message));
    });
    available = {
      jobId: randomUUID(),
      leaseId: randomUUID(),
      kind,
      input,
      attempt: 1,
      leaseExpiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    dispatch();
    return Promise.race([
      reply,
      exited.then(() => {
        throw new Error('private worker exited: ' + output);
      }),
    ]);
  };
  try {
    const repo = {
      runId,
      tenantId,
      owner: 'aicos-local-fixture',
      name: 'orders',
      credentialRef: 'env:GITHUB_TOKEN',
    };
    const profile = { runner: 'node_test', version: 1, timeoutSeconds: 30 };
    const messages = [
      { role: 'system', content: 'Answer briefly.' },
      { role: 'user', content: 'Status?' },
    ];
    const model = {
      tenantId,
      route: 'test:scripted',
      endpoint: null,
      messages,
      maxOutputTokens: 50,
    };
    for (const [kind, input] of [
      ['model_step', { ...model, runId, tools: [] }],
      [
        'plan_step',
        { ...model, planningRunId: randomUUID(), draftId: randomUUID(), timeoutMs: 10000 },
      ],
    ] as const)
      expect(PoolModelOutcome.parse(await send(kind, input))).toMatchObject({
        ok: true,
        response: { content: 'native pool answer' },
      });
    const prepared = PoolPrepared.parse(
      await send('prepare_workspace', { repo, baseSha: null, writes: [] }),
    );
    expect(prepared.files).toBeGreaterThan(0);
    const { baseSha } = prepared;
    const base = initialState(baseSha);
    const tool = async (name: string, args: object, workspaceState = base, extra: object = {}) =>
      PoolWorkspaceToolResult.parse(
        await send(name === 'run_tests' ? 'run_tests' : 'workspace_tool', {
          repo,
          name,
          arguments: args,
          workspaceState,
          ...extra,
        }),
      );
    expect(await tool('workspace_list', {})).toMatchObject({
      status: 'listed',
      files: expect.arrayContaining(['README.md']),
    });
    expect(await tool('workspace_children', {})).toMatchObject({
      status: 'children',
      entries: expect.arrayContaining([{ name: 'src', type: 'directory' }]),
    });
    expect(
      await tool('workspace_read', { path: 'README.md' }, base, {
        readWindow: { cursor: null, maxBytes: 64 },
        readRevision: true,
      }),
    ).toMatchObject({ status: 'read_window', revision: expect.stringMatching(/^sha256:/) });
    expect(await tool('workspace_search', { literal: 'orders' })).toMatchObject({
      status: 'searched',
      matches: expect.arrayContaining([expect.objectContaining({ path: 'src/orders.js' })]),
    });
    const filename = 'NATIVE.md',
      content = 'written by a native worker\n',
      edited = content.replace('written', 'edited');
    expect(
      await tool('workspace_write', { path: filename, content }, base, {
        writeGuard: { ifAbsent: true },
      }),
    ).toMatchObject({ status: 'written', created: true });
    const s1 = nextState(base, filename, contentSha(content));
    expect(
      await tool(
        'workspace_edit',
        { path: filename, revision: contentSha(content), oldText: 'written', newText: 'edited' },
        s1,
        { edit: { maxSerializedBytes: 3000 } },
      ),
    ).toMatchObject({ status: 'edited', content: edited });
    const s2 = nextState(s1, filename, contentSha(edited));
    expect(
      await tool('workspace_delete', { path: filename, revision: contentSha(edited) }, s2),
    ).toMatchObject({ status: 'deleted' });
    const s3 = nextState(s2, filename, null);
    const workspace = path.join(tmp, 'aicos-workspaces', runId);
    await rm(workspace, { recursive: true });
    expect(await tool('workspace_read', { path: filename }, s3)).toEqual({ status: 'lost' });
    const history = [contentSha(content), contentSha(edited), null].map((sha256) => ({
      path: filename,
      sha256,
    }));
    const recovery = {
      baseSha,
      tarballSha256: prepared.tarballSha256,
      files: [{ path: filename, content: null }],
      manifest: compactManifest(baseSha, history),
      operation: { seq: 9 },
    };
    expect(await tool('workspace_read', { path: 'README.md' }, s3, { recovery })).toMatchObject({
      status: 'read',
    });
    expect(await tool('run_tests', {}, s3, { testProfile: profile })).toMatchObject({
      status: 'tested',
      sandbox: { exitCode: 0 },
    });
    expect(
      PoolBaselineResult.parse(
        await send('baseline_tests', { repo, commitSha: baseSha, testProfile: profile }),
      ),
    ).toMatchObject({
      status: 'tested',
      tarballSha256: prepared.tarballSha256,
      sandbox: { exitCode: 0 },
    });
    const publish = {
      repo,
      baseSha,
      defaultBranch: 'main',
      branch: 'aicos/run-' + runId,
      paths: [filename],
      files: [{ path: filename, content }],
      taskTitle: 'Review native private worker changes',
      testProfile: profile,
      continuation: null,
      requireChange: true,
      onlyIfGreen: true,
    };
    const brokenPath = 'test/failure.test.js';
    const broken = {
      ...publish,
      paths: [brokenPath],
      files: [
        {
          path: brokenPath,
          content: "import test from 'node:test'; test('broken', () => { throw Error('broken') });",
        },
      ],
    };
    expect(PoolPublished.parse(await send('publish', { ...broken, repair: true }))).toMatchObject({
      status: 'repair',
    });
    expect(PoolPublished.parse(await send('publish', broken))).toMatchObject({
      status: 'withheld',
    });
    expect(
      PoolPublished.parse(
        await send('publish', {
          ...publish,
          testProfile: { ...profile, runner: 'python_unittest' },
        }),
      ),
    ).toMatchObject({ status: 'withheld', sandbox: null });
    expect(git.repo.pulls).toHaveLength(0);
    await expect(
      send('prepare_workspace', {
        repo: { ...repo, tenantId: randomUUID() },
        baseSha: null,
        writes: [],
      }),
    ).rejects.toThrow('PoolTenantMismatch');
    await expect(
      send('prepare_workspace', {
        repo,
        baseSha: null,
        writes: [{ path: '../bad', content: 'invalid' }],
      }),
    ).rejects.toThrow('PoolInputInvalid');
    const first = PoolPublished.parse(await send('publish', publish));
    expect(first).toMatchObject({ status: 'published', recovered: false, draft: false });
    expect(PoolPublished.parse(await send('publish', publish))).toMatchObject({
      status: 'published',
      recovered: true,
      pr: { number: 1 },
    });
    expect(git.repo.pulls).toHaveLength(1);
    expect(
      PoolPublished.parse(
        await send('publish', { ...publish, files: [{ path: filename, content: edited }] }),
      ),
    ).toMatchObject({ status: 'conflict', conflict: { kind: 'branch_other_tree' } });
    expect(
      PoolPublished.parse(
        await send('publish', { ...publish, files: [{ path: filename, content: null }] }),
      ),
    ).toMatchObject({ status: 'unchanged' });
  } finally {
    revoked = true;
    waiting?.writeHead(401).end();
    child.kill('SIGTERM');
    await exited.catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await git.close();
    await rm(tmp, { recursive: true, force: true });
  }
}, 120000);
