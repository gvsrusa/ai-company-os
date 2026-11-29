import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { escapeJson } from '@aicos/agent-runtime';
import { readWindow } from './read-window.js';
import { editFile, editRequest } from './workspace-edit.js';
import {
  SEARCH_CHUNK_BYTES,
  SEARCH_MAX_ENCODED,
  SEARCH_MAX_MATCHES,
  SEARCH_SCAN_BYTES,
  searchProblem,
  searchRequest,
  searchWorkspace,
  type SearchBinding,
  type SearchPage,
} from './workspace-search.js';
import { WorkspacePathError } from './workspace.js';

let root: string;
const b: SearchBinding = {
  runId: '11111111-1111-4111-8111-111111111111',
  state: `sha256:${'a'.repeat(64)}`,
};
const put = async (rel: string, content: string | Buffer) => {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), content);
};

/** Every page of a search, following the returned cursor. */
async function all(literal: string, dir = '.', bind = b): Promise<SearchPage[]> {
  const pages: SearchPage[] = [];
  let cursor: string | null = null;
  for (;;) {
    const p = await searchWorkspace(root, searchRequest({ literal, path: dir, cursor }), bind);
    pages.push(p);
    if (p.exhaustive) return pages;
    cursor = p.nextCursor;
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'workspace-search-'));
  await put('src/orders.js', "const ERR = 'order.total must be > 0';\nexport { ERR };\n");
  await put('src/a/deep.ts', 'export const fieldName = 1; // fieldName\n');
  await put('.git/config', 'fieldName in metadata');
  await put('node_modules/x/index.js', 'fieldName in a dependency');
  await put('outside.txt', 'fieldName outside');
  await symlink(path.join(root, 'outside.txt'), path.join(root, 'src/link.txt'));
  await mkdir(path.join(root, 'src/linked-dir-target'));
  await put('src/linked-dir-target/t.txt', 'fieldName behind a link');
  await symlink(path.join(root, 'src/linked-dir-target'), path.join(root, 'src/dirlink'));
  await put('assets/logo.bin', Buffer.from([0x89, 0x50, 0x00, 0x66, 0x69, 0x65, 0x6c, 0x64]));
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe('workspace_search (ADR-0151)', () => {
  it('finds literals with punctuation and gives byte offsets an edit can use', async () => {
    const [p] = await all("'order.total must be > 0'");
    expect(p!.exhaustive).toBe(true);
    expect(p!.nextCursor).toBeNull();
    expect(p!.matches).toEqual([
      {
        path: 'src/orders.js',
        start: 12,
        excerpt: "const ERR = 'order.total must be > 0';",
      },
    ]);
    // Regular-expression characters are literal text.
    expect((await all('.*'))[0]!.matches).toEqual([]);
  });

  it('skips blocked directories, symlinks and binary files; refuses blocked and linked paths', async () => {
    const pages = await all('fieldName');
    const matches = pages.flatMap((p) => p.matches);
    expect(matches.map((m) => [m.path, m.start])).toEqual([
      ['outside.txt', 0],
      ['src/a/deep.ts', 13],
      ['src/a/deep.ts', 31],
      ['src/linked-dir-target/t.txt', 0],
    ]);
    expect((await all('field'))[0]!.binaryFiles).toBe(1);
    expect(() => searchRequest({ literal: 'x', path: '.git' })).toThrow(WorkspacePathError);
    expect(() => searchRequest({ literal: 'x', path: 'node_modules/x' })).toThrow(
      WorkspacePathError,
    );
    expect(() => searchRequest({ literal: 'x', path: '../etc' })).toThrow(WorkspacePathError);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'x', path: 'src/dirlink' }), b),
    ).rejects.toThrow(/symlink/);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'x', path: 'src/orders.js' }), b),
    ).rejects.toThrow(/not a directory/);
  });

  it('validates the literal', () => {
    expect(() => searchRequest({ literal: '' })).toThrow(/not empty/);
    expect(() => searchRequest({ literal: 'a\0b' })).toThrow(/NUL/);
    expect(() => searchRequest({ literal: 'é'.repeat(101) })).toThrow(/at most 200 bytes/);
    expect(() => searchRequest({ literal: '\ud800' })).toThrow(/valid text/);
    expect(() => searchRequest({ literal: 'x', cursor: 'wl1:abc' })).toThrow(
      /not a workspace_search/,
    );
  });

  it('finds a match spanning a read chunk exactly once, with multibyte text around it', async () => {
    const literal = 'spanning_µ_literal';
    // The literal begins 5 bytes before the end of the first chunk.
    const before = 'é'.repeat((SEARCH_CHUNK_BYTES - 6) / 2) + 'x';
    const text = `${before}${literal}\n${'ö'.repeat(1000)}${literal}`;
    expect(Buffer.byteLength(before)).toBe(SEARCH_CHUNK_BYTES - 5);
    await put('span/one.txt', text);
    const [p] = await all(literal, 'span');
    expect(p!.matches.map((m) => m.start)).toEqual([
      SEARCH_CHUNK_BYTES - 5,
      Buffer.byteLength(`${before}${literal}\n${'ö'.repeat(1000)}`),
    ]);
    expect(p!.matches[0]!.excerpt.endsWith(literal)).toBe(true);
    expect(p!.binaryFiles).toBe(0);
  });

  it('a match-free scan stops at its byte budget, says it is not exhaustive and continues', async () => {
    const big = 'q'.repeat(1_500_000);
    for (const k of [1, 2, 3, 4]) await put(`budget/f${k}.txt`, big);
    await put('budget/f5.txt', 'the needle is here');
    const pages = await all('needle', 'budget');
    expect(pages.length).toBe(2);
    expect(pages[0]!.matches).toEqual([]);
    expect(pages[0]!.exhaustive).toBe(false);
    expect(pages[0]!.bytesScanned).toBe(SEARCH_SCAN_BYTES);
    expect(Buffer.byteLength(escapeJson(pages[0]))).toBeLessThan(2_000);
    expect(pages[1]!.matches.map((m) => m.path)).toEqual(['budget/f5.txt']);
    expect(pages.reduce((n, p) => n + p.bytesScanned, 0)).toBe(4 * 1_500_000 + 18);
  });

  it('bounds the matches and the encoded output, continuing without loss or repetition', async () => {
    const line = `${'<&>'.repeat(20)}hit${'"'.repeat(60)}\n`;
    await put('many/m.txt', line.repeat(400));
    const pages = await all('hit', 'many');
    const starts = pages.flatMap((p) => p.matches.map((m) => m.start));
    expect(starts).toEqual(Array.from({ length: 400 }, (_, k) => k * Buffer.byteLength(line) + 60));
    for (const p of pages) {
      expect(p.matches.length).toBeLessThanOrEqual(SEARCH_MAX_MATCHES);
      expect(Buffer.byteLength(escapeJson(p.matches))).toBeLessThanOrEqual(SEARCH_MAX_ENCODED);
    }
    expect(pages.length).toBeGreaterThan(8);
  });

  it('binds the cursor to the run, directory, literal and committed state', async () => {
    const first = await searchWorkspace(root, searchRequest({ literal: 'hit', path: 'many' }), b);
    const cursor = first.nextCursor;
    expect(cursor).toMatch(/^ws1:/);
    const after = { ...b, state: `sha256:${'b'.repeat(64)}` };
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'hit', path: 'many', cursor }), after),
    ).rejects.toThrow(/changed since this search began/);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'hix', path: 'many', cursor }), b),
    ).rejects.toThrow(/another literal/);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'hit', path: 'src', cursor }), b),
    ).rejects.toThrow(/not src/);
    await expect(
      searchWorkspace(root, searchRequest({ literal: 'hit', path: 'many', cursor }), {
        ...b,
        runId: '22222222-2222-4222-8222-222222222222',
      }),
    ).rejects.toThrow(/another run/);
  });

  it("re-checks a pool's search page against the request", async () => {
    const req = searchRequest({ literal: 'hit', path: 'many' });
    const p = await searchWorkspace(root, req, b);
    const page = { ...p, next: p.nextCursor };
    expect(searchProblem(page, req, b)).toBeNull();
    expect(searchProblem({ ...page, path: 'src' }, req, b)).toMatch(/different directory/);
    expect(searchProblem({ ...page, next: null }, req, b)).toMatch(/no continuation/);
    expect(searchProblem({ ...page, exhaustive: true }, req, b)).toMatch(/after the last/);
    expect(searchProblem({ ...page, matches: [...page.matches].reverse() }, req, b)).toMatch(
      /out of order/,
    );
    expect(
      searchProblem(
        { ...page, matches: [{ path: 'other/x.txt', start: 0, excerpt: 'hit' }] },
        req,
        b,
      ),
    ).toMatch(/outside the searched directory/);
    expect(
      searchProblem({ ...page, matches: [{ ...page.matches[0]!, excerpt: 'nothing' }] }, req, b),
    ).toMatch(/without the literal/);
    const other = await searchWorkspace(root, searchRequest({ literal: 'hix', path: 'many' }), b);
    expect(searchProblem({ ...page, next: other.nextCursor ?? 'ws1:x' }, req, b)).toMatch(
      /another search/,
    );
  });

  it('a page revision and a search offset are enough for an exact edit in a 150 KB file', async () => {
    const lineAt = (k: number) => `line ${k}: value = ${k % 7 === 3 ? 'TARGET' : 'other'};\n`;
    const text = '\uFEFF' + Array.from({ length: 6000 }, (_, k) => lineAt(k)).join('');
    expect(Buffer.byteLength(text)).toBeGreaterThan(150_000);
    await put('edit/big.txt', text);
    const hits = (await all('TARGET', 'edit')).flatMap((p) => p.matches);
    expect(hits.length).toBeGreaterThan(800); // duplicate text: a start is needed
    const mid = hits[Math.floor(hits.length / 2)]!;
    const page = await readWindow(root, 'edit/big.txt', b, {
      cursor: null,
      maxBytes: 64,
      revision: true,
    });
    expect(page.complete).toBe(false);
    const req = editRequest({
      path: 'edit/big.txt',
      revision: page.revision,
      oldText: 'TARGET',
      newText: 'REPLACED ✓',
      start: mid.start,
    });
    // Without the offset the duplicate text is refused, and nothing changes.
    await expect(editFile(root, 'edit/big.txt', { ...req, start: null })).rejects.toThrow(
      /occurs more than 5 times/,
    );
    const e = await editFile(root, 'edit/big.txt', req);
    const bytes = Buffer.from(text, 'utf8');
    const expected = Buffer.concat([
      bytes.subarray(0, mid.start),
      Buffer.from('REPLACED ✓'),
      bytes.subarray(mid.start + 6),
    ]);
    expect(Buffer.from(e.content, 'utf8').equals(expected)).toBe(true);
    expect((await readFile(path.join(root, 'edit/big.txt'))).equals(bytes)).toBe(true);
  });
});
