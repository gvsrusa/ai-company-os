import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { contentSha, initialState, nextState, pageProblem } from './working-copy.js';
import { workspaceDir } from './workspace.js';

/**
 * ADR-0127 on the private worker's own activities, with a REAL archive of a REAL temporary
 * repository: the pool trusts its working copy only in the platform's committed state, pages a
 * large listing with a bound continuation, and keeps the legacy shape for an older platform.
 */
const TENANT = randomUUID();
const RUN = randomUUID();
const HEAD = 'c'.repeat(40);
const ref = `env:${tenantSecretPrefix(TENANT)}POOL_WC_TOKEN`;
let tar: Uint8Array;
let src = '';
const files: string[] = [];

beforeAll(async () => {
  process.env[ref.slice(4)] = 'test-only-token';
  src = await mkdtemp(path.join(tmpdir(), 'pool-wc-'));
  for (let i = 0; i < 640; i++) files.push(`lib/part${i % 4}/f${String(i).padStart(3, '0')}.js`);
  files.push('zz/needed.test.js', 'package.json');
  files.sort();
  for (const p of [...files, 'node_modules/dep/index.js', '.github/ci.yml']) {
    await mkdir(path.dirname(path.join(src, 'repo-x', p)), { recursive: true });
    await writeFile(path.join(src, 'repo-x', p), `// ${p}\n`);
  }
  execFileSync('tar', ['-czf', path.join(src, 'r.tgz'), '-C', src, 'repo-x']);
  tar = readFileSync(path.join(src, 'r.tgz'));
});
afterAll(async () => {
  await rm(src, { recursive: true, force: true });
  await rm(workspaceDir(RUN), { recursive: true, force: true });
});

const repoFor = () =>
  ({
    provider: 'github',
    getRepository: async () => ({ headSha: HEAD, defaultBranch: 'main' }),
    downloadTarball: async () => tar,
  }) as unknown as RepositoryService;
const acts = createPoolActivities({
  tenantId: TENANT,
  modelFor: () => {
    throw new Error('no model');
  },
  log: pino({ level: 'silent' }),
  repoFor,
});
const repo = { tenantId: TENANT, runId: RUN, owner: 'acme', name: 'x', credentialRef: ref };
const tool = (name: string, args: Record<string, unknown>, workspaceState?: string) =>
  acts.poolWorkspaceTool({
    repo,
    name,
    arguments: args,
    ...(workspaceState ? { workspaceState } : {}),
  });

describe('private worker working copy (ADR-0127)', () => {
  it('lists more than 500 files completely in pages bound to the committed state; the legacy shape for an older platform', async () => {
    await acts.poolPrepareWorkspace({ repo, baseSha: null, writes: [] });
    const s0 = initialState(HEAD);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const r = PoolWorkspaceToolResult.parse(
        await tool('workspace_list', cursor ? { cursor } : {}, s0),
      );
      if (r.status !== 'listed') throw new Error(r.status);
      expect(r.total).toBe(files.length);
      expect(
        pageProblem(
          { files: r.files, total: r.total!, next: r.next! },
          '.',
          { runId: RUN, state: s0 },
          cursor,
        ),
      ).toBeNull();
      seen.push(...r.files);
      if (r.next === null) break;
      cursor = r.next!;
    }
    expect(seen).toEqual(files);
    expect(seen.at(-1)).toBe('zz/needed.test.js');
    // An older platform does not ask for pages: the first page in the shape it accepts.
    const legacy = await tool('workspace_list', {});
    expect(legacy).toEqual({ status: 'listed', files: files.slice(0, 500) });
  });

  it('an unrecorded write makes the copy lost until it is rebuilt from the records; a recorded one is current', async () => {
    await acts.poolPrepareWorkspace({ repo, baseSha: null, writes: [] });
    const s0 = initialState(HEAD);
    expect(await tool('workspace_write', { path: 'lib/new.js', content: 'one' }, s0)).toEqual({
      status: 'written',
      path: 'lib/new.js',
    });
    const s1 = nextState(s0, 'lib/new.js', contentSha('one'));
    // Recorded: the next job carries s1 and the copy is current.
    expect(await tool('workspace_read', { path: 'lib/new.js' }, s1)).toMatchObject({
      content: 'one',
    });
    // A write the platform never recorded (its record failed): the next job still says s1.
    await tool('workspace_write', { path: 'lib/new.js', content: 'unrecorded' }, s1);
    expect(await tool('workspace_read', { path: 'lib/new.js' }, s1)).toEqual({ status: 'lost' });
    // The platform rebuilds it from its records (base + recorded writes): current again.
    await acts.poolPrepareWorkspace({
      repo,
      baseSha: HEAD,
      writes: [{ path: 'lib/new.js', content: 'one' }],
    });
    expect(await tool('workspace_read', { path: 'lib/new.js' }, s1)).toMatchObject({
      content: 'one',
    });
    // A cursor taken before a write does not continue after it.
    const page = await tool('workspace_list', {}, s1);
    await tool('workspace_write', { path: 'lib/other.js', content: 'two' }, s1);
    const s2 = nextState(s1, 'lib/other.js', contentSha('two'));
    expect(await tool('workspace_list', { cursor: (page as { next: string }).next }, s2)).toEqual({
      status: 'error',
      message: expect.stringMatching(/working copy changed since this listing began/),
    });
  });

  it('the strict contract is the negotiation: an older pool refuses the new fields, the new fields are validated', () => {
    const input = { repo, name: 'workspace_list', arguments: {} };
    // This release accepts the committed state; an older one refuses it as an unknown key.
    const older = PoolWorkspaceToolInput.strip().strict().omit({ workspaceState: true });
    expect(
      older.safeParse({ ...input, workspaceState: initialState(HEAD) }).error?.issues[0]?.message,
    ).toMatch(/Unrecognized key: "workspaceState"/);
    const current = PoolWorkspaceToolInput.safeParse({
      ...input,
      workspaceState: initialState(HEAD),
    });
    expect(current.success).toBe(true);
    expect(PoolWorkspaceToolInput.safeParse({ ...input, workspaceState: 'x' }).success).toBe(false);
    const pub = {
      repo,
      baseSha: HEAD,
      defaultBranch: 'main',
      branch: `aicos/run-${RUN}`,
      paths: ['a.js'],
      files: [{ path: 'a.js', content: 'x' }],
      taskTitle: 't',
      testProfile: { runner: 'node_test', version: 1, timeoutSeconds: 120 },
      continuation: null,
    };
    expect(PoolPublishInput.safeParse(pub).success).toBe(true);
    expect(
      PoolPublishInput.safeParse({ ...pub, files: [{ path: '../a', content: 'x' }] }).success,
    ).toBe(false);
    expect(
      PoolWorkspaceToolResult.safeParse({ status: 'listed', files: ['a'], total: 1, next: 'other' })
        .success,
    ).toBe(false);
  });
});

describe('same-worker recovery on the private worker (ADR-0132)', () => {
  const digest = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  const own = async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'pool-rec-'));
    return {
      root,
      acts: createPoolActivities({
        tenantId: TENANT,
        modelFor: () => {
          throw new Error('no model');
        },
        log: pino({ level: 'silent' }),
        repoFor,
        workspaceRoot: root,
      }),
    };
  };
  const content = '// recovered\n';
  const state = nextState(initialState(HEAD), 'package.json', contentSha(content));
  const read = (w: Awaited<ReturnType<typeof own>>, recovery: Record<string, unknown>, s = state) =>
    w.acts.poolWorkspaceTool({
      repo,
      name: 'workspace_read',
      arguments: { path: 'package.json' },
      workspaceState: s,
      recovery,
    });
  const rec = (over: Record<string, unknown> = {}) => ({
    baseSha: HEAD,
    tarballSha256: digest(tar),
    writes: [{ path: 'package.json', content }],
    operation: { seq: 9 },
    ...over,
  });

  it('rebuilds an empty disk from the records and runs the operation in the same job', async () => {
    const w = await own();
    try {
      expect(await read(w, rec())).toEqual({ status: 'read', path: 'package.json', content });
      // Its own disk only: the default workspace root was never touched for this run.
      expect(readFileSync(path.join(w.root, `${RUN}.state.json`), 'utf8')).toContain(state);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });

  it('refuses an archive that is not the prepared one, and records that do not reproduce the state', async () => {
    const w = await own();
    try {
      await expect(
        read(w, rec({ tarballSha256: `sha256:${'0'.repeat(64)}` })),
      ).rejects.toMatchObject({
        type: 'RepositoryNotReady',
      });
      await expect(
        read(w, rec({ writes: [{ path: 'package.json', content: 'tampered' }] })),
      ).rejects.toMatchObject({ type: 'RepositoryNotReady' });
      // Nothing was left looking current: a plain job reports the copy lost.
      expect(
        await w.acts.poolWorkspaceTool({
          repo,
          name: 'workspace_read',
          arguments: { path: 'package.json' },
          workspaceState: state,
        }),
      ).toEqual({ status: 'lost' });
      await expect(
        w.acts.poolWorkspaceTool({ repo, name: 'workspace_read', arguments: {}, recovery: rec() }),
      ).rejects.toMatchObject({ type: 'PoolInputInvalid' });
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });
});
