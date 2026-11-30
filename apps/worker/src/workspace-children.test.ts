import { mkdir, mkdtemp, opendir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CHILDREN_PAGE_SIZE,
  childrenPage,
  childrenProblem,
  childrenRequest,
  type ChildrenBinding,
  type ChildrenPage,
} from './workspace-children.js';
import { searchRequest, searchWorkspace } from './workspace-search.js';
import { LIST_SCAN_LIMIT, listFiles, WorkspacePathError } from './workspace.js';

let root: string;
const b: ChildrenBinding = {
  runId: '11111111-1111-4111-8111-111111111111',
  state: `sha256:${'a'.repeat(64)}`,
};
const put = async (rel: string, content: string) => {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
};

/** A directory opener that records every directory opened. */
function instrumented() {
  const opened: string[] = [];
  return {
    opened,
    opendir: (abs: string) => {
      opened.push(path.relative(root, abs) || '.');
      return opendir(abs, { bufferSize: 64 });
    },
  };
}

/** Every page of a listing, following the returned cursor. */
async function pages(dir: string, bind = b): Promise<ChildrenPage[]> {
  const out: ChildrenPage[] = [];
  let cursor: string | null = null;
  for (;;) {
    const p = await childrenPage(root, childrenRequest({ path: dir, cursor }), bind);
    out.push(p);
    if (p.complete) return out;
    cursor = p.nextCursor;
  }
}

const WIDE = 1_234;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'workspace-children-'));
  // Above the recursive ceiling: 50,001 generated files under vendor/, the code under src/.
  const perDir = 1_000;
  const total = LIST_SCAN_LIMIT + 1;
  for (let d = 0; d * perDir < total; d++) {
    const dir = path.join(root, 'vendor', 'generated', `chunk-${String(d).padStart(3, '0')}`);
    await mkdir(dir, { recursive: true });
    const n = Math.min(perDir, total - d * perDir);
    await Promise.all(
      Array.from({ length: n }, (_, i) => writeFile(path.join(dir, `f${i}.txt`), 'generated\n')),
    );
  }
  await put('src/billing/invoice.ts', "throw new Error('invoice.total must be positive');\n");
  await put('src/index.ts', 'export {};\n');
  await put('README.md', '# Big repository\n');
  // Blocked names, symlinks and an empty directory at the root.
  await put('.git/config', '[core]\n');
  await put('.github/workflows/ci.yml', 'on: push\n');
  await put('node_modules/x/index.js', 'module.exports = 1;\n');
  await symlink(path.join(root, 'README.md'), path.join(root, 'readme-link.md'));
  await symlink(path.join(root, 'src'), path.join(root, 'src-link'));
  await mkdir(path.join(root, 'empty'));
  // A very wide single directory: files and directories.
  const wide = path.join(root, 'wide');
  await mkdir(wide);
  await Promise.all(
    Array.from({ length: WIDE }, (_, i) =>
      i % 10 === 0
        ? mkdir(path.join(wide, `e${String(i).padStart(5, '0')}`))
        : writeFile(path.join(wide, `e${String(i).padStart(5, '0')}`), 'x'),
    ),
  );
}, 180_000);
// Removing the 50,001-file fixture on a Docker Desktop bind mount can take as long as creating it.
afterAll(() => rm(root, { recursive: true, force: true }), 180_000);

describe('workspace_children (ADR-0156)', () => {
  it('finds a subtree of a repository above the recursive ceiling, then searches it', async () => {
    // The recursive walk is refused at the root: the agent cannot list or search it.
    await expect(listFiles(root, '.')).rejects.toThrow(/holds more than 50000 files/);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'invoice.total' }), b),
    ).rejects.toThrow(/holds more than 50000 files/);
    // The root's immediate entries name the real subtrees; nothing below the root is opened.
    const probe = instrumented();
    const p = await childrenPage(root, childrenRequest({}), b, { opendir: probe.opendir });
    expect(probe.opened).toEqual(['.']);
    expect(p).toEqual({
      path: '.',
      entries: [
        { name: 'README.md', type: 'file' },
        { name: 'empty', type: 'directory' },
        { name: 'src', type: 'directory' },
        { name: 'vendor', type: 'directory' },
        { name: 'wide', type: 'directory' },
      ],
      complete: true,
      nextCursor: null,
    });
    // The chosen subtree is small enough to search, and holds the literal.
    const found = await searchWorkspace(
      root,
      searchRequest({ literal: 'invoice.total', path: 'src' }),
      b,
    );
    expect(found.exhaustive).toBe(true);
    expect(found.matches).toEqual([
      expect.objectContaining({ path: 'src/billing/invoice.ts', start: 17 }),
    ]);
    // A nested directory lists only its own children too.
    const nested = instrumented();
    const v = await childrenPage(root, childrenRequest({ path: 'vendor/generated' }), b, {
      opendir: nested.opendir,
    });
    expect(nested.opened).toEqual(['vendor/generated']);
    expect(v.entries).toHaveLength(51);
    expect(v.entries.every((e) => e.type === 'directory')).toBe(true);
  });

  it('pages a very wide directory: sorted, bounded, every entry once', async () => {
    const all = await pages('wide');
    expect(all.map((p) => p.entries.length)).toEqual([
      CHILDREN_PAGE_SIZE,
      CHILDREN_PAGE_SIZE,
      WIDE - 2 * CHILDREN_PAGE_SIZE,
    ]);
    const names = all.flatMap((p) => p.entries.map((e) => e.name));
    expect(names).toEqual(Array.from({ length: WIDE }, (_, i) => `e${String(i).padStart(5, '0')}`));
    expect(all.flatMap((p) => p.entries).filter((e) => e.type === 'directory')).toHaveLength(124);
    expect(all.at(-1)?.nextCursor).toBeNull();
    // Each page is accepted by the platform's check of a pool's page.
    let cursor: string | null = null;
    for (const p of all) {
      expect(
        childrenProblem(
          { path: p.path, entries: p.entries, next: p.nextCursor },
          childrenRequest({ path: 'wide', cursor }),
          b,
        ),
      ).toBeNull();
      cursor = p.nextCursor;
    }
  });

  it('an empty directory has no entries and is complete', async () => {
    expect(await childrenPage(root, childrenRequest({ path: 'empty' }), b)).toEqual({
      path: 'empty',
      entries: [],
      complete: true,
      nextCursor: null,
    });
  });

  it('leaves out blocked names and symlinks; refuses blocked, linked and odd paths', async () => {
    const [p] = await pages('.');
    const names = p!.entries.map((e) => e.name);
    for (const n of ['.git', '.github', 'node_modules', 'readme-link.md', 'src-link'])
      expect(names).not.toContain(n);
    for (const bad of ['.git', '.github/workflows', 'node_modules/x', '../etc', '/etc', 'a\\b'])
      expect(() => childrenRequest({ path: bad })).toThrow(WorkspacePathError);
    await expect(childrenPage(root, childrenRequest({ path: 'src-link' }), b)).rejects.toThrow(
      /symlinks are not followed/,
    );
    await expect(childrenPage(root, childrenRequest({ path: 'README.md' }), b)).rejects.toThrow(
      /README.md is not a directory/,
    );
    await expect(childrenPage(root, childrenRequest({ path: 'missing' }), b)).rejects.toThrow(
      /no such file or directory: missing/,
    );
    expect(() => childrenRequest({ path: 42 })).toThrow(/path must be a relative directory/);
    // Normalized like every workspace path.
    expect(childrenRequest({ path: 'src/./billing/' }).dir).toBe('src/billing');
  });

  it('refuses a continuation after a write, or of another run or directory', async () => {
    const [first] = await pages('wide');
    const cursor = first!.nextCursor;
    expect(cursor).toMatch(/^wc1:/);
    const written = { ...b, state: `sha256:${'b'.repeat(64)}` };
    await expect(
      childrenPage(root, childrenRequest({ path: 'wide', cursor }), written),
    ).rejects.toThrow(/the working copy changed since this listing began/);
    await expect(
      childrenPage(root, childrenRequest({ path: 'wide', cursor }), {
        ...b,
        runId: '22222222-2222-4222-8222-222222222222',
      }),
    ).rejects.toThrow(/belongs to another run/);
    await expect(childrenPage(root, childrenRequest({ path: 'src', cursor }), b)).rejects.toThrow(
      /continues a listing of wide, not src/,
    );
    expect(() => childrenRequest({ path: 'wide', cursor: 'wl1:abc' })).toThrow(
      /not a workspace_children cursor/,
    );
    // Started again after the write: a fresh listing under the new state.
    const again = await childrenPage(root, childrenRequest({ path: 'wide' }), written);
    expect(again.entries[0]?.name).toBe('e00000');
  });

  it("refuses a pool page that is not what was asked or the run's records contradict", async () => {
    const req = childrenRequest({ path: 'src' });
    const page = await childrenPage(root, req, b);
    const ok = { path: page.path, entries: page.entries, next: page.nextCursor };
    expect(ok.entries).toEqual([
      { name: 'billing', type: 'directory' },
      { name: 'index.ts', type: 'file' },
    ]);
    expect(childrenProblem(ok, req, b, ['src/billing/invoice.ts', 'src/index.ts'])).toBeNull();
    expect(childrenProblem({ ...ok, path: '.' }, req, b)).toBe(
      'a listing of a different directory',
    );
    expect(childrenProblem({ ...ok, entries: [...ok.entries].reverse() }, req, b)).toBe(
      'entries not sorted or repeated',
    );
    expect(
      childrenProblem({ ...ok, entries: [{ name: 'node_modules', type: 'directory' }] }, req, b),
    ).toBe('an entry no workspace path names');
    expect(childrenProblem({ ...ok, entries: [{ name: 'a/b', type: 'file' }] }, req, b)).toBe(
      'an entry no workspace path names',
    );
    // A recorded write implies an entry: missing or typed differently, the page is refused.
    expect(childrenProblem(ok, req, b, ['src/new.ts'])).toBe(
      "an entry the run's recorded files imply is missing or of another type",
    );
    expect(childrenProblem(ok, req, b, ['src/index.ts/x.ts'])).toBe(
      "an entry the run's recorded files imply is missing or of another type",
    );
    // A recorded file outside the directory says nothing about it.
    expect(childrenProblem(ok, req, b, ['README.md', 'srcx/a.ts'])).toBeNull();
    // Continuations: only after the page's last name, only for this listing.
    const [w1, w2] = await pages('wide');
    const wreq = childrenRequest({ path: 'wide' });
    expect(childrenProblem({ path: 'wide', entries: w1!.entries, next: null }, wreq, b)).toBeNull();
    expect(
      childrenProblem({ path: 'wide', entries: w1!.entries, next: w2!.nextCursor }, wreq, b),
    ).toBe('a continuation that does not follow the page');
    expect(childrenProblem({ path: 'wide', entries: [], next: w1!.nextCursor }, wreq, b)).toBe(
      'a continuation after an empty page',
    );
    expect(
      childrenProblem({ path: 'wide', entries: w1!.entries, next: w1!.nextCursor }, wreq, {
        ...b,
        state: `sha256:${'c'.repeat(64)}`,
      }),
    ).toBe('a continuation for another listing');
    // The second page must follow the first page's cursor.
    const req2 = childrenRequest({ path: 'wide', cursor: w1!.nextCursor });
    expect(childrenProblem({ path: 'wide', entries: w1!.entries, next: null }, req2, b)).toBe(
      'a page that does not follow the cursor',
    );
    // A recorded file past the page's last name belongs to a later page.
    expect(
      childrenProblem({ path: 'wide', entries: w1!.entries, next: w1!.nextCursor }, wreq, b, [
        'wide/zzz.txt',
      ]),
    ).toBeNull();
  });
});
