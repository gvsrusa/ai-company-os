import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { escapeJson } from '@aicos/agent-runtime';
import {
  encodedSize,
  READ_WINDOW_MAX_BYTES,
  READ_WINDOW_MAX_ENCODED,
  readRequest,
  readWindow,
  windowProblem,
  type ReadBinding,
  type ReadWindow,
} from './read-window.js';
import { WorkspacePathError } from './workspace.js';

let root: string;
const b: ReadBinding = {
  runId: '11111111-1111-4111-8111-111111111111',
  state: `sha256:${'a'.repeat(64)}`,
};

/** Reads every page of a file with the returned cursor. */
async function all(rel: string, maxBytes: number, bind = b): Promise<ReadWindow[]> {
  const pages: ReadWindow[] = [];
  let cursor: string | null = null;
  for (;;) {
    const w = await readWindow(root, rel, bind, { cursor, maxBytes });
    pages.push(w);
    if (w.complete) return pages;
    cursor = w.nextCursor;
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'read-window-'));
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, '.git'));
  await writeFile(path.join(root, '.git/config'), 'secret');
  await writeFile(path.join(root, 'outside.txt'), 'x');
  await symlink(path.join(root, 'outside.txt'), path.join(root, 'src/link.txt'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe('bounded workspace_read (ADR-0136)', () => {
  it('reconstructs a file larger than the whole-file limit exactly, never splitting a character', async () => {
    // 300 KB, one very long line, with multibyte characters straddling every page boundary.
    const text = ('a'.repeat(99) + 'é€😀').repeat(2800);
    await writeFile(path.join(root, 'src/big.txt'), text);
    const pages = await all('src/big.txt', 4096);
    expect(pages.map((p) => p.content).join('')).toBe(text);
    expect(pages.length).toBeGreaterThan(70);
    let at = 0;
    for (const p of pages) {
      expect(p.start).toBe(at);
      expect(p.end - p.start).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(p.content)).toBe(p.end - p.start);
      expect(p.size).toBe(Buffer.byteLength(text));
      at = p.end;
    }
    expect(at).toBe(Buffer.byteLength(text));
    expect(pages.at(-1)!.nextCursor).toBeNull();
  });

  it('a boundary inside a 4-byte character ends the page before it', async () => {
    await writeFile(path.join(root, 'src/emoji.txt'), `${'x'.repeat(63)}😀tail`);
    const [first, second] = await all('src/emoji.txt', 64);
    expect(first!.content).toBe('x'.repeat(63));
    expect(first!.end).toBe(63);
    expect(second!.content).toBe('😀tail');
  });

  it('an empty file is empty text, a binary file is refused', async () => {
    await writeFile(path.join(root, 'src/empty.txt'), '');
    const [e] = await all('src/empty.txt', 64);
    expect(e).toMatchObject({ content: '', start: 0, end: 0, size: 0, complete: true });
    expect(e!.nextCursor).toBeNull();
    await writeFile(path.join(root, 'src/bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]));
    await expect(all('src/bin.dat', 64)).rejects.toThrow(/not UTF-8 text/);
    await writeFile(path.join(root, 'src/nul.txt'), 'abc\0def');
    await expect(all('src/nul.txt', 64)).rejects.toThrow(/not UTF-8 text/);
  });

  it('a file ending exactly at the page size is one complete page', async () => {
    await writeFile(path.join(root, 'src/exact.txt'), 'z'.repeat(READ_WINDOW_MAX_BYTES));
    const pages = await all('src/exact.txt', READ_WINDOW_MAX_BYTES);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ complete: true, end: READ_WINDOW_MAX_BYTES });
  });

  it('bounds the encoded response independently of the disk read', async () => {
    const text = '<&>"\n\u0001'.repeat(20_000);
    await writeFile(path.join(root, 'src/escaped.txt'), text);
    const pages = await all('src/escaped.txt', READ_WINDOW_MAX_BYTES);
    expect(pages.map((p) => p.content).join('')).toBe(text);
    for (const p of pages) {
      expect(encodedSize(p.content)).toBeLessThanOrEqual(READ_WINDOW_MAX_ENCODED);
      // The model-facing encoding is exactly what encodedSize counts (plus the quotes).
      expect(Buffer.byteLength(escapeJson(p.content))).toBe(encodedSize(p.content) + 2);
    }
    expect(pages[0]!.end - pages[0]!.start).toBeLessThan(READ_WINDOW_MAX_BYTES);
  });

  it('refuses a cursor after a write, for another run or another path, symlinks and metadata', async () => {
    const [first] = await readWindow(root, 'src/big.txt', b, { cursor: null, maxBytes: 64 }).then(
      (w) => [w],
    );
    const cursor = first!.nextCursor!;
    await expect(
      readWindow(
        root,
        'src/big.txt',
        { ...b, state: `sha256:${'b'.repeat(64)}` },
        {
          cursor,
          maxBytes: 64,
        },
      ),
    ).rejects.toThrow(/working copy changed since this read began/);
    await expect(
      readWindow(
        root,
        'src/big.txt',
        { ...b, runId: '22222222-2222-4222-8222-222222222222' },
        {
          cursor,
          maxBytes: 64,
        },
      ),
    ).rejects.toThrow(/belongs to another run/);
    await expect(readWindow(root, 'src/emoji.txt', b, { cursor, maxBytes: 64 })).rejects.toThrow(
      /continues src\/big.txt, not src\/emoji.txt/,
    );
    // The same path written differently is the same file.
    const again = await readWindow(root, './src//big.txt', b, { cursor, maxBytes: 64 });
    expect(again.start).toBe(first!.end);
    await expect(
      readWindow(root, 'src/link.txt', b, { cursor: null, maxBytes: 64 }),
    ).rejects.toThrow(/symlinks are not followed/);
    await expect(
      readWindow(root, '.git/config', b, { cursor: null, maxBytes: 64 }),
    ).rejects.toThrow(WorkspacePathError);
  });

  it('validates the request', () => {
    expect(readRequest({ maxBytes: 100 })).toEqual({ cursor: null, maxBytes: 100 });
    expect(() => readRequest({ maxBytes: 10 })).toThrow(/maxBytes must be/);
    expect(() => readRequest({ maxBytes: 1.5 })).toThrow(/maxBytes must be/);
    expect(() => readRequest({ maxBytes: READ_WINDOW_MAX_BYTES + 1 })).toThrow(/maxBytes/);
    expect(() => readRequest({ cursor: 'wl1:abc' })).toThrow(/not a workspace_read cursor/);
  });

  it("re-checks a pool's page against the request", async () => {
    const req = { cursor: null, maxBytes: 64 };
    const w = await readWindow(root, 'src/emoji.txt', b, req);
    const page = { ...w, next: w.nextCursor };
    expect(windowProblem(page, 'src/emoji.txt', b, req)).toBeNull();
    expect(windowProblem({ ...page, path: 'src/x' }, 'src/emoji.txt', b, req)).toMatch(/different/);
    expect(windowProblem({ ...page, start: 1 }, 'src/emoji.txt', b, req)).toMatch(/start/);
    expect(windowProblem({ ...page, content: 'y' }, 'src/emoji.txt', b, req)).toMatch(/range/);
    expect(windowProblem({ ...page, complete: true }, 'src/emoji.txt', b, req)).toMatch(
      /completion/,
    );
    expect(windowProblem({ ...page, next: null }, 'src/emoji.txt', b, req)).toMatch(
      /no continuation/,
    );
    expect(
      windowProblem(page, 'src/emoji.txt', { ...b, state: `sha256:${'c'.repeat(64)}` }, req),
    ).toMatch(/continuation for another read/);
    expect(windowProblem({ ...page, end: 999, size: 999 }, 'src/emoji.txt', b, req)).toMatch(
      /more bytes/,
    );
  });
});
