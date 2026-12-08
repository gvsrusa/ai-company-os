import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FolderRootList,
  GitChangePreview,
  GitIndexAttempt,
  type GitAction,
  type GitWorktree,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createPool, folderWorld, grantPath, type FolderWorld } from '../support/folder-grants.js';

/**
 * Cowork 10c end to end with the real private worker on a controlled temp repository with two
 * linked worktrees: inspection reports HEAD, branch, index checksum, staged and unstaged edits,
 * a new file, a rename and a binary file; reviewed changes stage, unstage and discard exactly the
 * selected paths of one worktree; an unseen byte change, a foreign index lock and a stale review
 * change nothing; the sibling worktrees' indexes, their files and every ref stay as they were.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let tmp: string;
let worker: ChildProcess | undefined;
let workerLog = '';
let poolToken = '';
const code = randomUUID();
const at = (...p: string[]) => path.join(tmp, 'code', ...p);

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).toString();
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 45_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${workerLog}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

function startWorker() {
  workerLog = '';
  worker = spawn(
    process.env.AICOS_PRIVATE_WORKER_BIN ?? path.resolve('target/debug/aicos-private-worker'),
    [],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: tmp,
        NODE_ENV: 'test',
        LOG_LEVEL: 'debug',
        POOL_CONCURRENCY: '1',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
        PRIVATE_POOL_TOKEN: poolToken,
        PRIVATE_POOL_STATE_DIR: path.join(tmp, 'state'),
        PRIVATE_POOL_FOLDER_ROOTS: path.join(tmp, 'roots.json'),
        PRIVATE_POOL_FOLDER_WRITE: 'dedicated',
        AICOS_API_URL: api.server,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  worker.stdout!.on('data', (b) => (workerLog += String(b)));
  worker.stderr!.on('data', (b) => (workerLog += String(b)));
}

async function stopWorker() {
  if (worker && worker.exitCode === null) {
    const exited = once(worker, 'exit');
    worker.kill('SIGTERM');
    await exited;
  }
}

async function attempt(id: string) {
  return GitIndexAttempt.parse(
    (await w.dave.get(`/v1/git-index-attempts/${id}`, w.h).expect(200)).body,
  );
}
async function settled(id: string) {
  return until(`attempt ${id}`, async () => {
    const a = await attempt(id);
    return ['queued', 'leased'].includes(a.status) ? undefined : a;
  });
}
async function inspect() {
  const r = await until('the inspection to be accepted', async () => {
    const res = await w.dave.post(
      `${grantPath(w.p.analyticsProject, code)}/git-inspections`,
      {},
      w.h,
    );
    // The worker reports `git-index-v1` shortly after it starts.
    if (res.status !== 202) workerLog += `\n${res.status} ${JSON.stringify(res.body)}`;
    return res.status === 202 ? res : undefined;
  });
  const done = await settled(r.body.id as string);
  expect(done.outcome, JSON.stringify(done)).toBe('inspected');
  return done;
}
const tree = (a: GitIndexAttempt, p: string) =>
  a.inspection!.worktrees.find((t) => t.path === p) as GitWorktree;
const entry = (t: GitWorktree, p: string) => t.entries.find((e) => e.path === p);

async function preview(i: GitIndexAttempt, t: GitWorktree, action: GitAction, paths: string[]) {
  return w.dave.post(
    `/v1/git-index-attempts/${i.id}/mutation-preview`,
    { worktreeId: t.id, action, paths },
    w.h,
  );
}
async function change(
  i: GitIndexAttempt,
  t: GitWorktree,
  action: GitAction,
  paths: string[],
  key = `git-${randomUUID()}`,
) {
  const p = await preview(i, t, action, paths);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const reviewed = GitChangePreview.parse(p.body);
  const confirmations = reviewed.paths
    .filter((x) => x.removesUntracked)
    .map((x) => ({ path: x.path, name: x.confirmName }));
  const c = await w.dave.post(
    `/v1/git-index-attempts/${i.id}/mutations`,
    { worktreeId: t.id, action, paths, reviewDigest: reviewed.reviewDigest, confirmations },
    { ...w.h, 'Idempotency-Key': key },
  );
  expect(c.status, JSON.stringify(c.body)).toBe(202);
  return settled(c.body.id as string);
}
const outcomes = (a: GitIndexAttempt) =>
  Object.fromEntries(a.mutation!.receipts.map((r) => [r.path, `${r.outcome}:${r.status}`]));
const refs = () => git(at('main'), 'for-each-ref', '--format=%(refname) %(objectname)');

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: {
      WORKER_POOLS_ENABLED: 'true',
      FOLDER_WRITE_BACK: 'enabled',
      POOL_HEARTBEAT_LIMIT_PER_MIN: '5000',
      POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000',
    },
  });
  w = await folderWorld(api, 'git-changes');
  poolToken = (await createPool(w, 'workstation')).token;
  tmp = await mkdtemp(path.join(tmpdir(), 'aicos-git-'));
  await mkdir(at('main'), { recursive: true });
  git(at('main'), 'init', '-q');
  await writeFile(at('main', 'a.txt'), 'one\n');
  await writeFile(at('main', 'old.txt'), 'to be renamed\n');
  await writeFile(at('main', 'bin.dat'), Buffer.from([0, 1, 2, 3]));
  git(at('main'), 'add', '.');
  git(at('main'), 'commit', '-qm', 'first');
  git(at('main'), 'worktree', 'add', '-q', '../wt-a');
  git(at('main'), 'worktree', 'add', '-q', '../wt-b');
  // Staged and unstaged edits to one path, a new file, a rename and a binary change.
  await writeFile(at('main', 'a.txt'), 'one\ntwo\n');
  git(at('main'), 'add', 'a.txt');
  await writeFile(at('main', 'a.txt'), 'one\ntwo\nthree\n');
  await writeFile(at('main', 'new.txt'), 'fresh\n');
  git(at('main'), 'mv', 'old.txt', 'renamed.txt');
  await writeFile(at('main', 'bin.dat'), Buffer.from([0, 9, 9, 9]));
  await writeFile(at('wt-a', 'a.txt'), 'sibling edit\n');
  await writeFile(
    path.join(tmp, 'roots.json'),
    JSON.stringify([{ handle: code, label: 'Code', path: at(), generation: 1, write: true }]),
  );
  startWorker();
  const list = await until('the folder to register', async () => {
    const l = FolderRootList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/folder-roots`, w.h).expect(200)).body,
    );
    return l.items.some((i) => i.rootHandle === code) ? l : undefined;
  });
  const installation = list.items.find((i) => i.rootHandle === code)!.installation.id;
  await w.alice
    .put(grantPath(w.p.analyticsProject, code), { access: 'read' }, { ...w.h, 'If-Match': '"0"' })
    .expect(200);
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/folder-write/installations/${installation}`,
      { dedicated: true },
      { ...w.h, 'If-Match': '"0"' },
    )
    .expect(200);
  await w.alice
    .put(
      `${grantPath(w.p.analyticsProject, code)}/write/publish`,
      { installationId: installation },
      { ...w.h, 'If-Match': '"0"' },
    )
    .expect(200);
}, 180_000);

afterAll(async () => {
  await stopWorker();
  if (tmp) await rm(tmp, { recursive: true, force: true });
  await api?.close();
  await db?.drop();
});

describe('Git changes (Cowork 10c, ADR-0235)', { timeout: 120_000 }, () => {
  let siblingIndex: Buffer;
  let before: string;

  it('inspects every worktree of the folder with exact diffs and reasons', async () => {
    const i = await inspect();
    expect(i.inspection!.worktrees.map((t) => t.path).sort()).toEqual(['main', 'wt-a', 'wt-b']);
    const main = tree(i, 'main');
    expect(main.head).toMatchObject({ state: 'commit', branch: 'main' });
    expect(tree(i, 'wt-a').head.branch).toBe('wt-a');
    expect(new Set(i.inspection!.worktrees.map((t) => t.repositoryId)).size).toBe(1);
    const a = entry(main, 'a.txt')!;
    expect([a.staged, a.unstaged]).toEqual(['M', 'M']);
    expect(a.stagedDiff!.added).toBe(1);
    expect(a.unstagedDiff!.hunks.flatMap((h) => h.lines).find((l) => l.op === 'add')!.text).toBe(
      'three',
    );
    expect(entry(main, 'new.txt')).toMatchObject({ staged: null, unstaged: '?', index: 'absent' });
    // A rename is reviewed as the removal of one path and the addition of another.
    expect(entry(main, 'old.txt')).toMatchObject({ staged: 'D', index: 'absent' });
    expect(entry(main, 'renamed.txt')).toMatchObject({ staged: 'A', head: 'absent' });
    expect(entry(main, 'bin.dat')!.unsupported).toBe('binary');
    // No host path leaves the machine.
    expect(JSON.stringify(i)).not.toContain(tmp);
    expect(i.mutationAvailability).toBe('available');
    siblingIndex = await readFile(at('main', '.git', 'worktrees', 'wt-a', 'index'));
    before = refs();
  });

  it('stages the selected path of one worktree and nothing else', async () => {
    const i = await inspect();
    const main = tree(i, 'main');
    const binary = await preview(i, main, 'stage', ['bin.dat']);
    expect(binary.body.code).toBe('git_change_unsupported');
    const none = await preview(i, main, 'unstage', ['new.txt']);
    expect(none.body.code).toBe('git_change_unsupported');
    const done = await change(i, main, 'stage', ['a.txt']);
    expect(done.outcome).toBe('applied');
    expect(outcomes(done)).toEqual({ 'a.txt': 'confirmed:staged' });
    expect(git(at('main'), 'show', ':a.txt')).toBe('one\ntwo\nthree\n');
    expect(git(at('main'), 'diff', '--name-only')).toBe('bin.dat\n');
    expect(await readFile(at('main', '.git', 'worktrees', 'wt-a', 'index'))).toEqual(siblingIndex);
    expect(await readFile(at('wt-a', 'a.txt'), 'utf8')).toBe('sibling edit\n');
    expect(refs()).toBe(before);
    // The inspection lists the change it reviewed.
    expect((await attempt(i.id)).changes[0]).toMatchObject({ id: done.id, outcome: 'applied' });
  });

  it('refuses an unseen byte change, a foreign index lock and a stale review', async () => {
    const i = await inspect();
    const main = tree(i, 'main');
    // Same HEAD, new working bytes after the review.
    const p = GitChangePreview.parse((await preview(i, main, 'stage', ['new.txt'])).body);
    await writeFile(at('main', 'new.txt'), 'fresh, then edited\n');
    const c = await w.dave.post(
      `/v1/git-index-attempts/${i.id}/mutations`,
      {
        worktreeId: main.id,
        action: 'stage',
        paths: ['new.txt'],
        reviewDigest: p.reviewDigest,
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': `git-${randomUUID()}` },
    );
    const changed = await settled(c.body.id as string);
    expect(outcomes(changed)).toEqual({ 'new.txt': 'refused:changed' });
    expect(git(at('main'), 'ls-files', 'new.txt')).toBe('');
    // A stale digest is refused before anything is queued.
    const stale = await w.dave.post(
      `/v1/git-index-attempts/${i.id}/mutations`,
      {
        worktreeId: main.id,
        action: 'stage',
        paths: ['new.txt'],
        reviewDigest: 'sha256:' + '0'.repeat(64),
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': `git-${randomUUID()}` },
    );
    expect(stale.body.code).toBe('git_change_review_changed');
    // Another Git command holds this worktree's lock: nothing changes, its lock stays.
    const fresh = await inspect();
    await writeFile(at('main', '.git', 'index.lock'), '');
    try {
      const locked = await change(fresh, tree(fresh, 'main'), 'stage', ['new.txt']);
      expect(outcomes(locked)).toEqual({ 'new.txt': 'refused:locked' });
      await stat(at('main', '.git', 'index.lock'));
    } finally {
      await rm(at('main', '.git', 'index.lock'));
    }
  });

  it('unstages everything listed, discards with a typed name, and replays by key', async () => {
    const i = await inspect();
    const main = tree(i, 'main');
    const staged = main.entries.filter((e) => e.staged && !e.unsupported).map((e) => e.path);
    expect(staged.sort()).toEqual(['a.txt', 'old.txt', 'renamed.txt']);
    const key = `git-${randomUUID()}`;
    const done = await change(i, main, 'unstage', staged, key);
    expect(done.outcome).toBe('applied');
    expect(git(at('main'), 'diff', '--cached', '--name-only')).toBe('');
    // The same confirmation again answers with the same change; a different one is refused.
    const p = GitChangePreview.parse((await preview(i, main, 'unstage', staged)).body);
    const replay = await w.dave.post(
      `/v1/git-index-attempts/${i.id}/mutations`,
      {
        worktreeId: main.id,
        action: 'unstage',
        paths: staged,
        reviewDigest: p.reviewDigest,
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': key },
    );
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(done.id);
    const reused = await w.dave.post(
      `/v1/git-index-attempts/${i.id}/mutations`,
      {
        worktreeId: main.id,
        action: 'unstage',
        paths: ['a.txt'],
        reviewDigest: 'sha256:' + '1'.repeat(64),
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': key },
    );
    expect(reused.status).toBe(422);

    const next = await inspect();
    const t = tree(next, 'main');
    const p2 = GitChangePreview.parse(
      (await preview(next, t, 'discard', ['a.txt', 'new.txt'])).body,
    );
    expect(p2.paths.find((x) => x.path === 'new.txt')).toMatchObject({
      removesUntracked: true,
      confirmName: 'new.txt',
    });
    const unconfirmed = await w.dave.post(
      `/v1/git-index-attempts/${next.id}/mutations`,
      {
        worktreeId: t.id,
        action: 'discard',
        paths: ['a.txt', 'new.txt'],
        reviewDigest: p2.reviewDigest,
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': `git-${randomUUID()}` },
    );
    expect(unconfirmed.body.code).toBe('git_change_confirmation_required');
    const discarded = await change(next, t, 'discard', ['a.txt', 'new.txt']);
    expect(outcomes(discarded)).toEqual({
      'a.txt': 'confirmed:restored',
      'new.txt': 'confirmed:removed',
    });
    expect(await readFile(at('main', 'a.txt'), 'utf8')).toBe('one\n');
    await expect(stat(at('main', 'new.txt'))).rejects.toThrow();
    expect(await readFile(at('wt-a', 'a.txt'), 'utf8')).toBe('sibling edit\n');
    expect(await readFile(at('main', '.git', 'worktrees', 'wt-a', 'index'))).toEqual(siblingIndex);
    expect(refs()).toBe(before);
  });

  it('applies a change queued while the worker was down exactly once after restart', async () => {
    const i = await inspect();
    const main = tree(i, 'main');
    await stopWorker();
    const p = GitChangePreview.parse((await preview(i, main, 'stage', ['renamed.txt'])).body);
    const c = await w.dave.post(
      `/v1/git-index-attempts/${i.id}/mutations`,
      {
        worktreeId: main.id,
        action: 'stage',
        paths: ['renamed.txt'],
        reviewDigest: p.reviewDigest,
        confirmations: [],
      },
      { ...w.h, 'Idempotency-Key': `git-${randomUUID()}` },
    );
    expect(c.status).toBe(202);
    expect((await attempt(c.body.id as string)).status).toBe('queued');
    startWorker();
    const done = await settled(c.body.id as string);
    expect(outcomes(done)).toEqual({ 'renamed.txt': 'confirmed:staged' });
    expect(done.attempt).toBe(1);
    expect(git(at('main'), 'diff', '--cached', '--name-only')).toBe('renamed.txt\n');
    expect(refs()).toBe(before);
  });
});
