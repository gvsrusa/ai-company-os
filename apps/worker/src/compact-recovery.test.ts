import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities, PoolJobError } from './pool.js';
import { PoolWorkspaceToolInput, PoolWorkspaceToolResult } from './pool-contract.js';
import { compactRecovery, poolCompactRecovery, serializedBytes } from './publication-limit.js';
import {
  compactManifest,
  compactProblem,
  contentSha,
  initialState,
  materialize,
  materializeCompact,
  stateOf,
  workingCopyCurrent,
} from './working-copy.js';

/**
 * ADR-0159 on real archives and real directories: a private working copy rebuilt from the
 * pinned base plus the latest committed content of each changed path (with a verified
 * manifest) is byte-for-byte the copy a full replay of the ordered write history builds, holds
 * the same committed state and continues the same listing cursors; a corrupt manifest, another
 * base, a wrong state or a tampered file is refused before anything is marked current.
 */
const TENANT = randomUUID();
const HEAD = 'd'.repeat(40);
const ref = `env:${tenantSecretPrefix(TENANT)}POOL_COMPACT_TOKEN`;
let src = '';
let tar: Uint8Array;
let tarSha = '';
const roots: string[] = [];

const BASE: Record<string, string> = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': "import { v } from '../src/value.mjs';\n",
  'README.md': 'fixture\n',
};

beforeAll(async () => {
  process.env[ref.slice(4)] = 'test-only-token';
  src = await mkdtemp(path.join(tmpdir(), 'pool-compact-'));
  for (const [p, c] of Object.entries(BASE)) {
    await mkdir(path.dirname(path.join(src, 'repo-c', p)), { recursive: true });
    await writeFile(path.join(src, 'repo-c', p), c);
  }
  execFileSync('tar', ['-czf', path.join(src, 'r.tgz'), '-C', src, 'repo-c']);
  tar = readFileSync(path.join(src, 'r.tgz'));
  tarSha = `sha256:${createHash('sha256').update(tar).digest('hex')}`;
});
afterAll(async () => {
  await rm(src, { recursive: true, force: true });
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const freshRoot = async () => {
  const r = await mkdtemp(path.join(tmpdir(), 'pool-compact-root-'));
  roots.push(r);
  return r;
};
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
async function tree(dir: string, rel = ''): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await tree(dir, p)));
    else out.push([p, contentSha((await readFile(path.join(dir, p))).toString('utf8'))]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Repeated repairs of one file, a second file written once in between. */
const big = (n: number) => `export const v = '${String(n).repeat(4000)}';\n`;
const WRITES = [
  { path: 'src/value.mjs', content: big(1) },
  { path: 'src/extra.mjs', content: 'export const extra = 1;\n' },
  { path: 'src/value.mjs', content: big(2) },
  { path: 'src/value.mjs', content: big(3) },
  { path: 'src/value.mjs', content: "export const v = 'final';\n" },
];
const history = WRITES.map((w) => ({ path: w.path, sha256: contentSha(w.content) }));

describe('compact private rebuild (ADR-0159)', () => {
  it('rebuilds the same bytes and committed state as a full replay, and lists with the same cursors', async () => {
    const full = path.join(await freshRoot(), 'full');
    const compact = path.join(await freshRoot(), 'compact');
    const fullState = await materialize(full, HEAD, tar, WRITES);
    const { files, manifest } = compactRecovery(HEAD, WRITES);
    expect(files).toEqual([
      { path: 'src/value.mjs', content: "export const v = 'final';\n" },
      { path: 'src/extra.mjs', content: 'export const extra = 1;\n' },
    ]);
    expect(manifest.history).toEqual(history);
    expect(manifest.state).toBe(stateOf(HEAD, history));
    const compactState = await materializeCompact(compact, tar, manifest, files);
    expect(compactState).toBe(fullState);
    expect(await tree(compact)).toEqual(await tree(full));
    expect(await workingCopyCurrent(compact, fullState)).toBe(true);
    // The history's state, not the final files' own: a later write continues identically.
    expect(fullState).not.toBe(
      stateOf(
        HEAD,
        files.map((f) => ({
          path: f.path,
          sha256: f.content === null ? null : contentSha(f.content),
        })),
      ),
    );
  });

  it('the compact recovery job is far smaller than the full history once one file is repaired repeatedly', () => {
    const repo = {
      tenantId: TENANT,
      runId: randomUUID(),
      owner: 'a',
      name: 'b',
      credentialRef: ref,
    };
    const delegate = { repo, name: 'run_tests', arguments: {}, workspaceState: initialState(HEAD) };
    const p = { baseSha: HEAD, tarballSha256: tarSha };
    const compactJob = poolCompactRecovery(delegate, p, WRITES, 7);
    const fullJob = {
      ...delegate,
      recovery: { ...p, writes: WRITES, operation: { seq: 7 } },
    };
    // Both are valid job inputs of a 1.0.0 worker.
    expect(PoolWorkspaceToolInput.safeParse(compactJob).success).toBe(true);
    expect(PoolWorkspaceToolInput.safeParse(fullJob).success).toBe(true);
    expect(serializedBytes(fullJob)).toBeGreaterThan(12_000);
    expect(serializedBytes(compactJob)).toBeLessThan(2_000);
    // Either writes, or files with their manifest; never both, never neither.
    const both = { ...compactJob, recovery: { ...compactJob.recovery, writes: WRITES } };
    expect(PoolWorkspaceToolInput.safeParse(both).success).toBe(false);
    const noManifest = { ...compactJob.recovery, manifest: undefined };
    expect(PoolWorkspaceToolInput.safeParse({ ...compactJob, recovery: noManifest }).success).toBe(
      false,
    );
  });

  it('refuses a corrupt manifest, another base, a wrong state and tampered content', async () => {
    const { files, manifest } = compactRecovery(HEAD, WRITES);
    const expected = { baseSha: HEAD, state: manifest.state };
    expect(compactProblem(manifest, files, expected)).toBeNull();
    expect(compactProblem(manifest, files, { ...expected, baseSha: 'e'.repeat(40) })).toMatch(
      /another base/,
    );
    expect(compactProblem(manifest, files, { ...expected, state: initialState(HEAD) })).toMatch(
      /committed state/,
    );
    // History reordered: it no longer derives the state.
    const reordered = { ...manifest, history: [...manifest.history].reverse() };
    expect(compactProblem(reordered, files, expected)).toMatch(/does not derive/);
    // The final digests claim an earlier write.
    const stale = {
      ...manifest,
      files: [
        { path: 'src/value.mjs', sha256: history[0]?.sha256 ?? '' },
        ...manifest.files.slice(1),
      ],
    };
    expect(compactProblem(stale, files, expected)).toMatch(/latest writes/);
    // A file's content does not hash to its digest.
    const tampered = [{ path: 'src/value.mjs', content: 'tampered' }, ...files.slice(1)];
    expect(compactProblem(manifest, tampered, expected)).toMatch(/do not match/);
    // A path left out.
    expect(compactProblem(manifest, files.slice(0, 1), expected)).toMatch(/do not match/);
    const dir = path.join(await freshRoot(), 'refused');
    await expect(materializeCompact(dir, tar, manifest, tampered)).rejects.toThrow(/do not match/);
    expect(await workingCopyCurrent(dir, manifest.state)).toBe(false);
  });

  it('a lost copy is rebuilt compactly on another worker; it runs the operation only for the right base and state', async () => {
    const runId = randomUUID();
    const repo = { tenantId: TENANT, runId, owner: 'acme', name: 'c', credentialRef: ref };
    const state = stateOf(HEAD, history);
    const { files, manifest } = compactRecovery(HEAD, WRITES);
    const job = (over: Record<string, unknown> = {}, rec: Record<string, unknown> = {}) => ({
      repo,
      name: 'workspace_read',
      arguments: { path: 'src/value.mjs' },
      workspaceState: state,
      recovery: {
        baseSha: HEAD,
        tarballSha256: tarSha,
        files,
        manifest,
        operation: { seq: 12 },
        ...rec,
      },
      ...over,
    });
    // Another worker with an empty disk (two workers of one pool never share one).
    const other = workerAt(await freshRoot());
    const r = PoolWorkspaceToolResult.parse(await other.poolWorkspaceTool(job()));
    expect(r).toEqual({
      status: 'read',
      path: 'src/value.mjs',
      content: "export const v = 'final';\n",
    });
    // The next plain job of the run finds the copy current in the committed state.
    expect(
      await other.poolWorkspaceTool({
        repo,
        name: 'workspace_read',
        arguments: { path: 'src/extra.mjs' },
        workspaceState: state,
      }),
    ).toEqual({ status: 'read', path: 'src/extra.mjs', content: 'export const extra = 1;\n' });

    // A manifest for another base, a wrong state, a wrong archive: nothing runs.
    const fresh = workerAt(await freshRoot());
    await expect(
      fresh.poolWorkspaceTool(job({}, { manifest: { ...manifest, baseSha: 'e'.repeat(40) } })),
    ).rejects.toBeInstanceOf(PoolJobError);
    await expect(
      fresh.poolWorkspaceTool(job({ workspaceState: initialState(HEAD) })),
    ).rejects.toThrow(/not for the run's base and committed state/);
    await expect(
      fresh.poolWorkspaceTool(job({}, { tarballSha256: `sha256:${'0'.repeat(64)}` })),
    ).rejects.toThrow(/does not match the one the run was prepared from/);
    await expect(
      fresh.poolWorkspaceTool(
        job({}, { files: [{ path: 'src/value.mjs', content: 'tampered' }, ...files.slice(1)] }),
      ),
    ).rejects.toThrow(/do not match the manifest/);
    // Nothing above left a copy that looks current.
    expect(
      await fresh.poolWorkspaceTool({
        repo,
        name: 'workspace_read',
        arguments: { path: 'src/value.mjs' },
        workspaceState: state,
      }),
    ).toEqual({ status: 'lost' });
  });
});

describe('guarded whole-file write on a private worker (ADR-0159)', () => {
  it('checks the precondition against the committed copy before anything is pending', async () => {
    const root = await freshRoot();
    const w = workerAt(root);
    const runId = randomUUID();
    const repo = { tenantId: TENANT, runId, owner: 'acme', name: 'c', credentialRef: ref };
    await w.poolPrepareWorkspace({ repo, baseSha: null, writes: [] });
    const s0 = initialState(HEAD);
    const write = (args: Record<string, unknown>, writeGuard: Record<string, unknown>, s = s0) =>
      w.poolWorkspaceTool({
        repo,
        name: 'workspace_write',
        arguments: args,
        workspaceState: s,
        writeGuard,
      });
    const A = contentSha(BASE['src/value.mjs'] ?? '');
    // Create over an existing file: refused, with the file's revision; nothing pending.
    expect(
      await write({ path: 'src/value.mjs', content: 'x', ifAbsent: true }, { ifAbsent: true }),
    ).toEqual({
      status: 'error',
      message: expect.stringContaining(`file exists; its revision is ${A}`) as unknown as string,
    });
    // Replace a stale revision: refused; replace a missing file: refused.
    const stale = `sha256:${'1'.repeat(64)}`;
    expect(
      await write({ path: 'src/value.mjs', content: 'x', revision: stale }, { revision: stale }),
    ).toMatchObject({
      status: 'error',
      message: expect.stringMatching(/^the file changed since revision/) as unknown as string,
    });
    expect(
      await write({ path: 'src/none.mjs', content: 'x', revision: A }, { revision: A }),
    ).toMatchObject({
      status: 'error',
      message: expect.stringContaining('(no such file)') as unknown as string,
    });
    // None of the refusals touched the copy: still current in s0, base bytes intact.
    expect(await workingCopyCurrent(path.join(root, runId), s0)).toBe(true);
    expect(await readFile(path.join(root, runId, 'src/value.mjs'), 'utf8')).toBe(
      BASE['src/value.mjs'],
    );
    // The right revision replaces it; creating a new file works.
    expect(
      await write({ path: 'src/value.mjs', content: 'B', revision: A }, { revision: A }),
    ).toEqual({ status: 'written', path: 'src/value.mjs', created: false });
    const s1 = stateOf(HEAD, [{ path: 'src/value.mjs', sha256: contentSha('B') }]);
    expect(
      await write({ path: 'src/new.mjs', content: 'n', ifAbsent: true }, { ifAbsent: true }, s1),
    ).toEqual({ status: 'written', path: 'src/new.mjs', created: true });
    // A guard with an unrecognized shape is refused by the contract (strict input).
    expect(
      PoolWorkspaceToolInput.safeParse({
        repo,
        name: 'workspace_write',
        arguments: {},
        workspaceState: s0,
        writeGuard: { ifAbsent: true, revision: A },
      }).success,
    ).toBe(false);
  });
});

describe('compact manifest shape', () => {
  it('names the base, the state of the full history, every write and the final digests', () => {
    const m = compactManifest(HEAD, history);
    expect(m).toEqual({
      v: 1,
      baseSha: HEAD,
      state: stateOf(HEAD, history),
      history,
      files: [
        { path: 'src/value.mjs', sha256: contentSha("export const v = 'final';\n") },
        { path: 'src/extra.mjs', sha256: contentSha('export const extra = 1;\n') },
      ],
    });
  });
});

describe('compact rebuild of a copy with no writes yet', () => {
  it('is a valid job and rebuilds the base in its initial state', async () => {
    const { files, manifest } = compactRecovery(HEAD, []);
    expect(files).toEqual([]);
    expect(manifest.state).toBe(initialState(HEAD));
    const repo = {
      tenantId: TENANT,
      runId: randomUUID(),
      owner: 'a',
      name: 'b',
      credentialRef: ref,
    };
    const job = poolCompactRecovery(
      {
        repo,
        name: 'workspace_read',
        arguments: { path: 'README.md' },
        workspaceState: manifest.state,
      },
      { baseSha: HEAD, tarballSha256: tarSha },
      [],
      3,
    );
    expect(PoolWorkspaceToolInput.safeParse(job).success).toBe(true);
    const w = workerAt(await freshRoot());
    expect(await w.poolWorkspaceTool(job)).toEqual({
      status: 'read',
      path: 'README.md',
      content: 'fixture\n',
    });
  });
});
