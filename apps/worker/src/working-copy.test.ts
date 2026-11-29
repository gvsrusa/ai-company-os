import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  beginWrite,
  cleanCopy,
  contentSha,
  decodeCursor,
  encodeCursor,
  finalFiles,
  initialState,
  listingPage,
  materialize,
  nextState,
  pageProblem,
  stateOf,
  workingCopyCurrent,
} from './working-copy.js';
import {
  countFiles,
  LIST_PAGE_SIZE,
  listFiles,
  writeText,
  WorkspacePathError,
} from './workspace.js';

/**
 * ADR-0127 on REAL temporary repositories (real files, real tar archives): the working copy is
 * trusted only in its committed state, rebuilt otherwise, final verification uses a clean copy,
 * and a large repository is listed completely, page by page, with a bound continuation.
 */
const scratch: string[] = [];
afterAll(async () => {
  for (const d of scratch) await rm(d, { recursive: true, force: true });
});
async function temp(prefix: string) {
  const d = await mkdtemp(path.join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

/** A GitHub-style archive (one top-level directory) of `files`. */
async function archive(files: Record<string, string>): Promise<Uint8Array> {
  const src = await temp('wc-src-');
  for (const [p, c] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(src, 'repo-abc', p)), { recursive: true });
    await writeFile(path.join(src, 'repo-abc', p), c);
  }
  await mkdir(path.join(src, 'repo-abc'), { recursive: true });
  const out = path.join(src, 'repo.tgz');
  execFileSync('tar', ['-czf', out, '-C', src, 'repo-abc']);
  return readFileSync(out);
}

const BASE = 'a'.repeat(40);
const RUN = randomUUID();

/** 1203 eligible files over nested directories, plus excluded entries. */
async function bigRepo(): Promise<{ dir: string; eligible: string[] }> {
  const parent = await temp('wc-big-');
  const dir = path.join(parent, RUN);
  const eligible: string[] = [];
  for (let a = 0; a < 3; a++)
    for (let b = 0; b < 401; b++) {
      const p = `pkg${a}/mod${String(b % 7)}/file-${String(b).padStart(3, '0')}.js`;
      eligible.push(p);
    }
  // The needed file sorts last of all (it must be on the final page).
  eligible.push('zz/entry/main.test.js');
  for (const p of eligible) {
    await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await writeFile(path.join(dir, p), '//');
  }
  // Excluded: VCS/CI metadata, dependencies, symbolic links; empty directories have no files.
  for (const p of [
    '.git/config',
    '.github/workflows/ci.yml',
    'node_modules/x/index.js',
    'pkg0/node_modules/y.js',
  ]) {
    await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await writeFile(path.join(dir, p), 'x');
  }
  await symlink(path.join(dir, 'pkg0'), path.join(dir, 'link'));
  await mkdir(path.join(dir, 'empty/nested'), { recursive: true });
  return { dir, eligible: eligible.sort() };
}

describe('paged workspace listing (ADR-0127)', () => {
  it('lists more than 500 nested files completely: every eligible path exactly once, the last one on the final page', async () => {
    const { dir, eligible } = await bigRepo();
    expect(eligible.length).toBe(1204);
    const b = { runId: RUN, state: initialState(BASE) };
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    let last: string[];
    for (;;) {
      const page = await listingPage(dir, b, cursor ? { cursor } : {});
      pages += 1;
      expect(page.total).toBe(1204);
      expect(page.files.length).toBeLessThanOrEqual(LIST_PAGE_SIZE);
      expect(
        pageProblem(
          { files: page.files, total: page.total, next: page.nextCursor },
          '.',
          b,
          cursor ?? undefined,
        ),
      ).toBeNull();
      seen.push(...page.files);
      last = page.files;
      if (page.complete) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(eligible);
    expect(new Set(seen).size).toBe(seen.length);
    expect(last.at(-1)).toBe('zz/entry/main.test.js');
    expect(
      seen.some((p) => /(^|\/)(\.git|\.github|node_modules)\//.test(p) || p.startsWith('link')),
    ).toBe(false);
    // Deterministic: the same request gives the same page.
    const again = await listingPage(dir, b, {});
    expect(again.files).toEqual(eligible.slice(0, 500));
  });

  it('a subdirectory is paged on its own; its cursor does not continue another directory', async () => {
    const { dir, eligible } = await bigRepo();
    const b = { runId: RUN, state: initialState(BASE) };
    const first = await listingPage(dir, b, { path: 'pkg1/' });
    const under = eligible.filter((p) => p.startsWith('pkg1/'));
    expect(first.path).toBe('pkg1');
    expect(first.total).toBe(under.length);
    expect(first.complete).toBe(true);
    expect(first.files).toEqual(under);
    const root = await listingPage(dir, b, {});
    await expect(listingPage(dir, b, { path: 'pkg1', cursor: root.nextCursor })).rejects.toThrow(
      /continues a listing of \., not pkg1/,
    );
  });

  it('exactly 500 files is one complete page; an empty directory is complete and empty', async () => {
    const parent = await temp('wc-500-');
    const dir = path.join(parent, RUN);
    for (let i = 0; i < 500; i++) {
      await mkdir(path.join(dir, `d${i % 5}`), { recursive: true });
      await writeFile(path.join(dir, `d${i % 5}`, `f${i}.txt`), '');
    }
    await mkdir(path.join(dir, 'empty'), { recursive: true });
    const b = { runId: RUN, state: initialState(BASE) };
    const page = await listingPage(dir, b, {});
    expect(page).toMatchObject({ total: 500, complete: true, nextCursor: null });
    expect(page.files).toHaveLength(500);
    expect(await listingPage(dir, b, { path: 'empty' })).toEqual({
      path: 'empty',
      files: [],
      total: 0,
      complete: true,
      nextCursor: null,
    });
    // Never cut off part-way: past the scan limit the directory is refused, not truncated.
    await expect(listFiles(dir, '.', 499)).rejects.toThrow(
      /holds more than 499 files; list a subdirectory/,
    );
    expect(await countFiles(dir)).toBe(500);
    // Path restrictions still apply to listing.
    await expect(listingPage(dir, b, { path: '../x' })).rejects.toThrow(WorkspacePathError);
    await expect(listingPage(dir, b, { path: '.git' })).rejects.toThrow(WorkspacePathError);
  });

  it('a cursor is refused for another run, after a write (changed state), or when forged', async () => {
    const { dir } = await bigRepo();
    const s0 = initialState(BASE);
    const page = await listingPage(dir, { runId: RUN, state: s0 }, {});
    const next = page.nextCursor!;
    await expect(
      listingPage(dir, { runId: randomUUID(), state: s0 }, { cursor: next }),
    ).rejects.toThrow(/belongs to another run; call workspace_list again without a cursor/);
    const s1 = nextState(s0, 'pkg0/new.js', contentSha('x'));
    await expect(listingPage(dir, { runId: RUN, state: s1 }, { cursor: next })).rejects.toThrow(
      /working copy changed since this listing began/,
    );
    for (const bad of ['nope', 'wl1:!!', `wl1:${Buffer.from('{}').toString('base64url')}`, 42])
      await expect(listingPage(dir, { runId: RUN, state: s0 }, { cursor: bad })).rejects.toThrow(
        /not a workspace_list cursor/,
      );
    expect(decodeCursor(next, '.', { runId: RUN, state: s0 })).toBe(page.files.at(-1));
  });

  it('checks a page a private worker returned against what was asked', () => {
    const b = { runId: RUN, state: initialState(BASE) };
    const next = encodeCursor({ r: RUN, p: '.', s: b.state, a: 'b' });
    expect(pageProblem({ files: ['a', 'b'], total: 3, next }, '.', b, undefined)).toBeNull();
    expect(pageProblem({ files: ['b', 'a'], total: 3, next: null }, '.', b, undefined)).toMatch(
      /sorted/,
    );
    expect(pageProblem({ files: ['a', 'a'], total: 3, next: null }, '.', b, undefined)).toMatch(
      /repeated/,
    );
    expect(pageProblem({ files: ['x/a'], total: 1, next: null }, 'src', b, undefined)).toMatch(
      /outside/,
    );
    expect(pageProblem({ files: ['a', 'c'], total: 3, next }, '.', b, undefined)).toMatch(
      /does not follow the page/,
    );
    const other = encodeCursor({ r: randomUUID(), p: '.', s: b.state, a: 'b' });
    expect(pageProblem({ files: ['a', 'b'], total: 3, next: other }, '.', b, undefined)).toMatch(
      /another listing/,
    );
    expect(pageProblem({ files: ['a'], total: 3, next: null }, '.', b, next)).toMatch(
      /does not follow the cursor/,
    );
    expect(
      pageProblem(
        {
          files: Array.from({ length: 501 }, (_, i) => `f${String(i).padStart(4, '0')}`),
          total: 501,
          next: null,
        },
        '.',
        b,
        undefined,
      ),
    ).toMatch(/more than one page/);
  });
});

describe('working copy recovery (ADR-0127)', () => {
  it('materializes base + writes in a fresh directory; the last write to a path wins; the state matches the records', async () => {
    const tar = await archive({ 'src/a.js': 'base a', 'README.md': 'hi' });
    const parent = await temp('wc-mat-');
    const dir = path.join(parent, RUN);
    const writes = [
      { path: 'src/a.js', content: 'first' },
      { path: 'src/b.js', content: 'b' },
      { path: 'src/a.js', content: 'second' },
    ];
    const state = await materialize(dir, BASE, tar, writes);
    expect(state).toBe(
      stateOf(
        BASE,
        writes.map((w) => ({ path: w.path, sha256: contentSha(w.content) })),
      ),
    );
    expect(readFileSync(path.join(dir, 'src/a.js'), 'utf8')).toBe('second');
    expect(finalFiles(writes)).toEqual([
      { path: 'src/a.js', content: 'second' },
      { path: 'src/b.js', content: 'b' },
    ]);
    expect(await workingCopyCurrent(dir, state)).toBe(true);
    expect(readdirSync(parent).filter((n) => n.includes('.build-'))).toEqual([]);
  });

  it('an interrupted extraction is never used: no sidecar, or a half-built directory left behind, means rebuild', async () => {
    const tar = await archive({ 'src/a.js': 'base' });
    const parent = await temp('wc-int-');
    const dir = path.join(parent, RUN);
    const s0 = initialState(BASE);
    // A crash mid-extraction before ADR-0127 left a partial directory in place, no sidecar.
    await mkdir(path.join(dir, 'src'), { recursive: true });
    expect(await workingCopyCurrent(dir, s0)).toBe(false);
    // A crash mid-extraction now leaves only a build directory, which is cleared next time.
    await mkdir(path.join(`${dir}.build-${randomUUID()}`, 'src'), { recursive: true });
    await materialize(dir, BASE, tar, []);
    expect(readdirSync(parent).filter((n) => n.includes('.build-'))).toEqual([]);
    expect(await workingCopyCurrent(dir, s0)).toBe(true);
    // A corrupt archive fails the build and leaves the exposed copy as it was.
    await expect(materialize(dir, BASE, new Uint8Array([1, 2, 3]), [])).rejects.toThrow();
    expect(await workingCopyCurrent(dir, s0)).toBe(true);
    expect(readdirSync(parent).filter((n) => n.includes('.build-'))).toEqual([]);
  });

  it('a write that touched disk but never committed makes the copy uncertain; a committed one becomes current', async () => {
    const tar = await archive({ 'src/a.js': 'base' });
    const parent = await temp('wc-pend-');
    const dir = path.join(parent, RUN);
    const s0 = await materialize(dir, BASE, tar, []);
    // Write 1 commits (the run records it): the next check sees its state and promotes it.
    expect(await beginWrite(dir, './src/a.js', 'one')).toBe('src/a.js');
    await writeText(dir, 'src/a.js', 'one');
    const s1 = nextState(s0, 'src/a.js', contentSha('one'));
    expect(await workingCopyCurrent(dir, s1)).toBe(true);
    // Write 2 reaches disk but its transaction never commits: the run's state is still s1.
    await beginWrite(dir, 'src/a.js', 'unrecorded');
    await writeText(dir, 'src/a.js', 'unrecorded');
    expect(await workingCopyCurrent(dir, s1)).toBe(false);
    // Rebuilt from the records, the copy holds the committed content again.
    const rebuilt = await materialize(dir, BASE, tar, [{ path: 'src/a.js', content: 'one' }]);
    expect(rebuilt).toBe(s1);
    expect(readFileSync(path.join(dir, 'src/a.js'), 'utf8')).toBe('one');
    // An invalid write is refused before anything is marked or written.
    await expect(beginWrite(dir, '../x', 'y')).rejects.toThrow(WorkspacePathError);
    expect(await workingCopyCurrent(dir, s1)).toBe(true);
  });

  it('a clean copy holds the base and the recorded files only, never what the working copy picked up', async () => {
    const tar = await archive({ 'src/a.js': 'base', 'test/a.test.js': 'ok' });
    const parent = await temp('wc-clean-');
    const dir = path.join(parent, RUN);
    await materialize(dir, BASE, tar, [{ path: 'src/a.js', content: 'recorded' }]);
    // Drift in the working copy: an unrecorded overwrite and an extra file.
    await writeFile(path.join(dir, 'src/a.js'), 'drift');
    await writeFile(path.join(dir, 'test/extra.test.js'), 'fails');
    const clean = await cleanCopy(dir, BASE, tar, [{ path: 'src/a.js', content: 'recorded' }]);
    try {
      expect(readFileSync(path.join(clean.dir, 'src/a.js'), 'utf8')).toBe('recorded');
      expect(existsSync(path.join(clean.dir, 'test/extra.test.js'))).toBe(false);
      expect(existsSync(path.join(clean.dir, 'test/a.test.js'))).toBe(true);
    } finally {
      await clean.remove();
    }
    expect(existsSync(clean.dir)).toBe(false);
  });
});
