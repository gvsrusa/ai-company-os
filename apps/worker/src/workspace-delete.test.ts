import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from './pool.js';
import {
  PoolPublishInput,
  PoolWorkspaceToolInput,
  PoolWorkspaceToolResult,
} from './pool-contract.js';
import { compactRecovery, poolPublication } from './publication-limit.js';
import { workspaceRevision } from './publication.js';
import { refusalCode } from './tool-refusal.js';
import { checkDelete, deleteRequest, removeFile } from './workspace-delete.js';
import {
  beginDelete,
  cleanCopy,
  compactManifest,
  compactProblem,
  contentSha,
  finalFiles,
  initialState,
  materialize,
  materializeCompact,
  nextState,
  stateOf,
  workingCopyCurrent,
  type FileOp,
} from './working-copy.js';

/**
 * ADR-0164 on real archives and real directories: a revision-checked deletion is an ordered
 * operation with an explicit absent state. A full replay, a compact rebuild and a clean
 * verification copy all remove the path and reach the same committed state as the working copy
 * that made it; an empty file is another state; a refused deletion changes nothing.
 */
const TENANT = randomUUID();
const HEAD = 'e'.repeat(40);
const ref = `env:${tenantSecretPrefix(TENANT)}POOL_DELETE_TOKEN`;
let src = '';
let tar: Uint8Array;
let tarSha = '';
const roots: string[] = [];

const BASE: Record<string, string> = {
  'src/value.mjs': "export const v = 'base';\n",
  'src/legacy/old.mjs': 'export const old = 1;\n',
  'fixtures/obsolete.json': '{"old":true}\n',
  'README.md': 'fixture\n',
};
const rev = (s: string) => contentSha(s);

beforeAll(async () => {
  process.env[ref.slice(4)] = 'test-only-token';
  src = await mkdtemp(path.join(tmpdir(), 'ws-delete-'));
  for (const [p, c] of Object.entries(BASE)) {
    await mkdir(path.dirname(path.join(src, 'repo-d', p)), { recursive: true });
    await writeFile(path.join(src, 'repo-d', p), c);
  }
  execFileSync('tar', ['-czf', path.join(src, 'r.tgz'), '-C', src, 'repo-d']);
  tar = readFileSync(path.join(src, 'r.tgz'));
  tarSha = `sha256:${createHash('sha256').update(tar).digest('hex')}`;
});
afterAll(async () => {
  await rm(src, { recursive: true, force: true });
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const freshRoot = async () => {
  const r = await mkdtemp(path.join(tmpdir(), 'ws-delete-root-'));
  roots.push(r);
  return r;
};
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );
const workerAt = (root: string) =>
  createPoolActivities({
    tenantId: TENANT,
    modelFor: () => {
      throw new Error('no model');
    },
    log: pino({ level: 'silent' }),
    repoFor: () =>
      ({
        provider: 'github',
        getRepository: async () => ({ headSha: HEAD, defaultBranch: 'main' }),
        downloadTarball: async () => tar,
      }) as unknown as RepositoryService,
    workspaceRoot: root,
  });

/** Every file under `dir` with its bytes' digest, sorted by path. */
async function tree(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(`${p}/`, ...(await tree(dir, p)));
    else out.push(`${p} ${contentSha((await readFile(path.join(dir, p))).toString('utf8'))}`);
  }
  return out.sort();
}

describe('the deletion request (ADR-0164)', () => {
  it('needs a well-formed revision', () => {
    expect(() => deleteRequest({ path: 'a' })).toThrow(/set revision/);
    expect(() => deleteRequest({ path: 'a', revision: 'abc' })).toThrow(/revision must be/);
    expect(deleteRequest({ path: 'a', revision: rev('x') })).toEqual({ revision: rev('x') });
  });

  it('refuses stale revisions, missing paths, directories, symlinks and traversal; touches nothing', async () => {
    const dir = path.join(await freshRoot(), 'w');
    await materialize(dir, HEAD, tar, []);
    await symlink('../README.md', path.join(dir, 'src/link.md'));
    const before = await tree(dir);
    const cases: [Record<string, unknown>, string, string][] = [
      [
        { path: 'src/value.mjs', revision: rev('other') },
        'the file changed since',
        'stale_revision',
      ],
      [{ path: 'src/none.mjs', revision: rev('x') }, 'no such file', 'not_found'],
      [{ path: 'src/legacy', revision: rev('x') }, 'is a directory', 'path_refused'],
      [{ path: 'src/link.md', revision: rev('x') }, 'symlinks are not followed', 'path_refused'],
      [{ path: '../outside.txt', revision: rev('x') }, 'is not allowed', 'path_refused'],
      [{ path: '/etc/passwd', revision: rev('x') }, 'must be relative', 'path_refused'],
      [{ path: '.git/config', revision: rev('x') }, 'is not allowed', 'path_refused'],
    ];
    for (const [args, message, code] of cases) {
      const e = await checkDelete(dir, args.path, args).catch((x: unknown) => x as Error);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toContain(message);
      expect(refusalCode((e as Error).message)).toBe(code);
    }
    expect(await tree(dir)).toEqual(before);
    expect(await workingCopyCurrent(dir, initialState(HEAD))).toBe(true);
  });
});

describe('the absent state (ADR-0164)', () => {
  it('is a state of its own: never an empty file, and delete-then-recreate moves on from it', () => {
    const s0 = initialState(HEAD);
    expect(nextState(s0, 'a', null)).not.toBe(nextState(s0, 'a', contentSha('')));
    expect(stateOf(HEAD, [{ path: 'a', sha256: null }])).toBe(nextState(s0, 'a', null));
    expect(workspaceRevision(HEAD, [{ path: 'a', content: null }])).not.toBe(
      workspaceRevision(HEAD, [{ path: 'a', content: '' }]),
    );
    // The last operation wins; the first-write order is kept.
    expect(
      finalFiles([
        { path: 'a', content: '1' },
        { path: 'b', content: null },
        { path: 'a', content: null },
        { path: 'b', content: 'again' },
      ]),
    ).toEqual([
      { path: 'a', content: null },
      { path: 'b', content: 'again' },
    ]);
  });

  it('a live deletion, a full replay and a compact rebuild hold the same tree and state', async () => {
    const live = path.join(await freshRoot(), 'live');
    await materialize(live, HEAD, tar, []);
    const ops: FileOp[] = [
      { path: 'src/value.mjs', content: "export const v = 'changed';\n" },
      { path: 'src/legacy/old.mjs', content: null },
      { path: 'fixtures/obsolete.json', content: null },
      { path: 'fixtures/obsolete.json', content: '{"recreated":true}\n' },
      { path: 'src/new.mjs', content: 'export const n = 1;\n' },
      { path: 'src/new.mjs', content: null },
    ];
    // The live copy: each deletion checked against its revision, marked pending, then removed.
    const { writeText } = await import('./workspace.js');
    const { beginWrite } = await import('./working-copy.js');
    let state = initialState(HEAD);
    for (const op of ops) {
      if (op.content === null) {
        const current = (await readFile(path.join(live, op.path))).toString('utf8');
        const d = await checkDelete(live, op.path, { revision: rev(current) });
        await beginDelete(live, d.path);
        await removeFile(live, d.path);
        state = nextState(state, d.path, null);
      } else {
        await beginWrite(live, op.path, op.content);
        await writeText(live, op.path, op.content);
        state = nextState(state, op.path, contentSha(op.content));
      }
      // The run commits it: the pending operation becomes current.
      expect(await workingCopyCurrent(live, state)).toBe(true);
    }
    expect(await exists(path.join(live, 'src/legacy'))).toBe(false); // left empty: pruned
    const full = path.join(await freshRoot(), 'full');
    expect(await materialize(full, HEAD, tar, ops)).toBe(state);
    const { files, manifest } = compactRecovery(HEAD, ops);
    expect(manifest.state).toBe(state);
    expect(compactProblem(manifest, files, { baseSha: HEAD, state })).toBeNull();
    const compact = path.join(await freshRoot(), 'compact');
    expect(await materializeCompact(compact, tar, manifest, files)).toBe(state);
    expect(await tree(full)).toEqual(await tree(live));
    expect(await tree(compact)).toEqual(await tree(live));
    expect(await tree(live)).not.toContain(expect.stringContaining('old.mjs'));
    // A manifest that says "deleted" for content, or content for "deleted", is refused.
    const lying = compactManifest(
      HEAD,
      ops.map((o) => ({
        path: o.path,
        sha256: o.content === null ? contentSha('') : contentSha(o.content),
      })),
    );
    expect(compactProblem(lying, files, { baseSha: HEAD, state })).not.toBeNull();
    expect(
      compactProblem(
        manifest,
        files.map((f) => (f.content === null ? { ...f, content: '' } : f)),
        { baseSha: HEAD, state },
      ),
    ).toBe('the files do not match the manifest');
  });

  it('the clean copy removes base files, ignores a created-then-deleted path and names what it deleted', async () => {
    const dir = path.join(await freshRoot(), 'run');
    const files = finalFiles([
      { path: 'src/new.mjs', content: 'x' },
      { path: 'src/new.mjs', content: null },
      { path: 'fixtures/obsolete.json', content: null },
      { path: 'src/value.mjs', content: "export const v = 'changed';\n" },
    ]);
    const clean = await cleanCopy(dir, HEAD, tar, files);
    try {
      expect(clean.deleted).toEqual([
        { path: 'fixtures/obsolete.json', sha256: rev(BASE['fixtures/obsolete.json'] ?? '') },
      ]);
      expect(clean.changes.map((c) => c.path)).toEqual(['fixtures/obsolete.json', 'src/value.mjs']);
      expect(await exists(path.join(clean.dir, 'fixtures'))).toBe(false);
      expect(await exists(path.join(clean.dir, 'src/new.mjs'))).toBe(false);
    } finally {
      await clean.remove();
    }
  });
});

describe('deletion on a private worker (ADR-0164)', () => {
  it('checks the revision against the committed copy; a refusal leaves state and disk as they were', async () => {
    const root = await freshRoot();
    const w = workerAt(root);
    const runId = randomUUID();
    const repo = { tenantId: TENANT, runId, owner: 'acme', name: 'd', credentialRef: ref };
    await w.poolPrepareWorkspace({ repo, baseSha: null, writes: [] });
    const s0 = initialState(HEAD);
    const del = (args: Record<string, unknown>, s = s0) =>
      w.poolWorkspaceTool({ repo, name: 'workspace_delete', arguments: args, workspaceState: s });
    for (const args of [
      { path: 'src/value.mjs', revision: rev('stale') },
      { path: 'src/none.mjs', revision: rev('x') },
      { path: 'src/legacy', revision: rev('x') },
      { path: '../x', revision: rev('x') },
    ])
      expect(PoolWorkspaceToolResult.parse(await del(args)).status).toBe('error');
    // Nothing became pending: the copy is still exactly the base.
    expect(await workingCopyCurrent(path.join(root, runId), s0)).toBe(true);
    const ok = PoolWorkspaceToolResult.parse(
      await del({ path: 'src/value.mjs', revision: rev(BASE['src/value.mjs'] ?? '') }),
    );
    expect(ok).toEqual({
      status: 'deleted',
      path: 'src/value.mjs',
      previous: rev(BASE['src/value.mjs'] ?? ''),
    });
    const s1 = nextState(s0, 'src/value.mjs', null);
    // Recorded by the platform: the next job in that state finds the file absent.
    expect(
      PoolWorkspaceToolResult.parse(
        await w.poolWorkspaceTool({
          repo,
          name: 'workspace_read',
          arguments: { path: 'src/value.mjs' },
          workspaceState: s1,
        }),
      ),
    ).toEqual({ status: 'error', message: 'no such file' });
  });

  it('a lost copy with a deletion is rebuilt on another worker, full or compact', async () => {
    const ops: FileOp[] = [
      { path: 'src/legacy/old.mjs', content: null },
      { path: 'src/value.mjs', content: 'v2\n' },
    ];
    const state = stateOf(
      HEAD,
      ops.map((o) => ({ path: o.path, sha256: o.content === null ? null : contentSha(o.content) })),
    );
    const repo = {
      tenantId: TENANT,
      runId: randomUUID(),
      owner: 'acme',
      name: 'd',
      credentialRef: ref,
    };
    const base = {
      repo,
      name: 'workspace_list',
      arguments: {},
      workspaceState: state,
    };
    for (const recovery of [
      { baseSha: HEAD, tarballSha256: tarSha, writes: ops, operation: { seq: 9 } },
      {
        baseSha: HEAD,
        tarballSha256: tarSha,
        ...compactRecovery(HEAD, ops),
        operation: { seq: 9 },
      },
    ]) {
      const job = { ...base, repo: { ...repo, runId: randomUUID() }, recovery };
      expect(PoolWorkspaceToolInput.safeParse(job).success).toBe(true);
      const r = PoolWorkspaceToolResult.parse(
        await workerAt(await freshRoot()).poolWorkspaceTool(job),
      );
      expect(r.status).toBe('listed');
      if (r.status === 'listed') {
        expect(r.files).not.toContain('src/legacy/old.mjs');
        expect(r.files).toContain('src/value.mjs');
      }
    }
  });

  it('a publication carries deletions as absent content only to a worker that understands them', () => {
    const p = poolPublication({
      runId: randomUUID(),
      repo: { tenantId: TENANT, runId: randomUUID(), owner: 'acme', name: 'd', credentialRef: ref },
      prepared: { baseSha: HEAD, defaultBranch: 'main' },
      files: [
        { path: 'src/value.mjs', content: 'v2\n' },
        { path: 'fixtures/obsolete.json', content: null },
      ],
      taskTitle: 'Remove the obsolete fixture',
      testProfile: { runner: 'node_test', version: 1, timeoutSeconds: 60 },
      repair: false,
    });
    expect(PoolPublishInput.safeParse(p).success).toBe(true);
    expect(p.paths).toEqual(['src/value.mjs', 'fixtures/obsolete.json']);
    expect(p.files?.[1]).toEqual({ path: 'fixtures/obsolete.json', content: null });
  });
});
