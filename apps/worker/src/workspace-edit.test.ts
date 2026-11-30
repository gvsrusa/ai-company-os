import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyEdit, editFile, editRequest, fileRevision } from './workspace-edit.js';
import { refusalCode } from './tool-refusal.js';
import { MAX_FILE_BYTES, WorkspacePathError } from './workspace.js';

const TEXT = 'línea 1: café €\nlínea 2: 😀 ok\nlínea 3: café €\n';
const buf = Buffer.from(TEXT, 'utf8');
const rev = fileRevision(buf);
const req = (o: Record<string, unknown>) =>
  editRequest({ revision: rev, oldText: 'ok', newText: 'bien', ...o });
const refusal = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(WorkspacePathError);
    return refusalCode((e as Error).message);
  }
  throw new Error('not refused');
};

describe('workspace_edit (ADR-0147)', () => {
  it('replaces one exact range of a multibyte file and names the new revision', () => {
    const e = applyEdit(buf, req({}));
    expect(e.content).toBe(TEXT.replace('ok', 'bien'));
    expect(e.sha256).toBe(fileRevision(e.content));
    expect(e.revision).toBe(rev);
    expect(e.start).toBe(buf.indexOf('ok'));
    expect(e.bytes).toBe(Buffer.byteLength(e.content));
    expect([e.removedBytes, e.insertedBytes]).toEqual([2, 4]);
    // An ambiguous text is replaced at the named offset only.
    const second = buf.lastIndexOf(Buffer.from('café €'));
    const at = applyEdit(buf, req({ oldText: 'café €', newText: 'thé ¥', start: second }));
    expect(at.content).toBe('línea 1: café €\nlínea 2: 😀 ok\nlínea 3: thé ¥\n');
    // Deleting text.
    expect(applyEdit(buf, req({ oldText: ' 😀', newText: '' })).content).toBe(
      TEXT.replace(' 😀', ''),
    );
  });

  it('refuses a stale revision, a split character, a mismatch, an ambiguous text and an oversized result', () => {
    expect(refusal(() => applyEdit(buf, req({ revision: fileRevision('other') })))).toBe(
      'stale_revision',
    );
    const emoji = buf.indexOf(Buffer.from('😀'));
    expect(refusal(() => applyEdit(buf, req({ oldText: '😀', start: emoji + 1 })))).toBe(
      'split_character',
    );
    expect(refusal(() => applyEdit(buf, req({ oldText: 'missing' })))).toBe('text_mismatch');
    expect(refusal(() => applyEdit(buf, req({ oldText: 'ok', start: 0 })))).toBe('text_mismatch');
    expect(refusal(() => applyEdit(buf, req({ oldText: 'café €' })))).toBe('ambiguous_text');
    const near = Buffer.from('x'.repeat(MAX_FILE_BYTES - 1) + 'y');
    expect(
      refusal(() =>
        applyEdit(near, editRequest({ revision: fileRevision(near), oldText: 'y', newText: 'yz' })),
      ),
    ).toBe('size_limit');
    // The private bound on the serialized content.
    expect(refusal(() => applyEdit(buf, req({}), { maxSerializedBytes: 10 }))).toBe('size_limit');
    expect(applyEdit(buf, req({}), { maxSerializedBytes: 1000 }).content).toContain('bien');
    // Not text.
    const bin = Buffer.from([0x61, 0xff, 0x62]);
    expect(() =>
      applyEdit(bin, editRequest({ revision: fileRevision(bin), oldText: 'a', newText: 'b' })),
    ).toThrow(/not UTF-8 text/);
  });

  it('preserves the byte order mark and counts overlapping byte matches', () => {
    const text = '\uFEFFaaaaaaa😀';
    const input = Buffer.from(text);
    const replace = (changes: Record<string, unknown>) =>
      editRequest({ revision: fileRevision(input), oldText: 'aa', newText: 'x', ...changes });
    expect(() => applyEdit(input, replace({}))).toThrow(
      /more than 5 times.*at bytes 3, 4, 5, 6, 7/,
    );
    expect(applyEdit(input, replace({ start: 4 })).content).toBe('\uFEFFaxaaaa😀');
  });

  it('validates the arguments without touching any disk', () => {
    expect(() => editRequest({ revision: 'abc', oldText: 'a', newText: 'b' })).toThrow(/revision/);
    expect(() => editRequest({ revision: rev, oldText: '', newText: 'b' })).toThrow(/oldText/);
    expect(() => editRequest({ revision: rev, oldText: 'a', newText: 1 })).toThrow(/newText/);
    expect(() => editRequest({ revision: rev, oldText: '\ud800', newText: 'b' })).toThrow(
      /lone surrogates/,
    );
    expect(() => editRequest({ revision: rev, oldText: 'a', newText: 'a' })).toThrow(/same/);
    expect(() => editRequest({ revision: rev, oldText: 'a', newText: 'b', start: -1 })).toThrow(
      /start/,
    );
    expect(() => editRequest({ revision: rev, oldText: 'a', newText: 'b', start: 1.5 })).toThrow(
      /start/,
    );
    expect(editRequest({ revision: rev, oldText: 'a', newText: 'b', start: null }).start).toBe(
      null,
    );
  });

  describe('on disk', () => {
    let root: string;
    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'edit-test-'));
      await mkdir(path.join(root, 'src'));
      await writeFile(path.join(root, 'src/a.txt'), TEXT);
      await mkdir(path.join(root, '.git'));
      await writeFile(path.join(root, '.git/config'), 'x');
      await symlink(path.join(root, 'src/a.txt'), path.join(root, 'link.txt'));
    });
    afterAll(() => rm(root, { recursive: true, force: true }));

    it('reads the file under the write path rules and leaves it unchanged', async () => {
      const e = await editFile(root, 'src/./a.txt', req({}));
      expect(e.path).toBe('src/a.txt');
      expect(e.content).toBe(TEXT.replace('ok', 'bien'));
      // editFile computes; the caller writes.
      expect(await readFile(path.join(root, 'src/a.txt'), 'utf8')).toBe(TEXT);
      await expect(editFile(root, '.git/config', req({}))).rejects.toThrow(/not allowed/);
      await expect(editFile(root, '../a.txt', req({}))).rejects.toThrow(WorkspacePathError);
      await expect(editFile(root, 'link.txt', req({}))).rejects.toThrow(/symlink/);
      await expect(editFile(root, 'src/none.txt', req({}))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  });
});
