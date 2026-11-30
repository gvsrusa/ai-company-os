import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refusalCode } from './tool-refusal.js';
import { contentSha } from './working-copy.js';
import {
  checkGuardedWrite,
  currentRevision,
  guardHolds,
  writeGuardRequest,
} from './workspace-write-guard.js';

/** ADR-0159: the precondition of a whole-file write, on a real directory. */
let dir = '';
const A = 'export const v = 1;\n';
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'write-guard-'));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src/a.mjs'), A);
  await symlink(path.join(dir, 'src/a.mjs'), path.join(dir, 'src/link.mjs'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const REV = `sha256:${'a'.repeat(64)}`;

it('refuses a symlink anywhere along the path when checking a file revision', async () => {
  await symlink(path.join(dir, 'src'), path.join(dir, 'linked-directory'));
  await expect(currentRevision(dir, 'linked-directory/a.mjs')).rejects.toThrow(
    'symlinks are not followed',
  );
  expect(await currentRevision(dir, 'src/absent/child')).toBeNull();
});

describe('writeGuardRequest', () => {
  it('creates without a revision, replaces only a named one', () => {
    expect(writeGuardRequest({ ifAbsent: true })).toEqual({ ifAbsent: true });
    expect(writeGuardRequest({ revision: REV })).toEqual({ revision: REV });
    expect(writeGuardRequest({ ifAbsent: false, revision: REV })).toEqual({ revision: REV });
    // Without a revision a write only creates.
    expect(writeGuardRequest({})).toEqual({ ifAbsent: true });
    expect(() => writeGuardRequest({ ifAbsent: false })).toThrow(/to replace an existing file/);
    expect(() => writeGuardRequest({ ifAbsent: true, revision: REV })).toThrow(/not both/);
    expect(() => writeGuardRequest({ ifAbsent: 'yes' })).toThrow(/true or false/);
    expect(() => writeGuardRequest({ revision: 'sha256:ABC' })).toThrow(/revision must be/);
    expect(
      refusalCode(
        (() => {
          try {
            writeGuardRequest({ ifAbsent: false });
          } catch (e) {
            return (e as Error).message;
          }
          return '';
        })(),
      ),
    ).toBe('invalid_input');
  });
});

describe('guardHolds', () => {
  it('refuses with a code the model can act on, naming the current revision', () => {
    const cur = contentSha(A);
    const exists = () => guardHolds('src/a.mjs', { ifAbsent: true }, cur);
    expect(exists).toThrow(`file exists; its revision is ${cur}`);
    const msg = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    };
    expect(refusalCode(msg(exists))).toBe('file_exists');
    const stale = () => guardHolds('src/a.mjs', { revision: REV }, cur);
    expect(msg(stale)).toContain(`its revision is now ${cur}`);
    expect(refusalCode(msg(stale))).toBe('stale_revision');
    const missing = () => guardHolds('src/b.mjs', { revision: REV }, null);
    expect(refusalCode(msg(missing))).toBe('not_found');
    expect(guardHolds('src/b.mjs', { ifAbsent: true }, null)).toBe(true);
    expect(guardHolds('src/a.mjs', { revision: cur }, cur)).toBe(false);
  });
});

describe('checkGuardedWrite', () => {
  it('reads the revision from the working copy and refuses links and directories', async () => {
    expect(await currentRevision(dir, 'src/a.mjs')).toBe(contentSha(A));
    expect(await currentRevision(dir, 'src/none.mjs')).toBeNull();
    expect(await currentRevision(dir, 'src/a.mjs/x')).toBeNull();
    await expect(currentRevision(dir, 'src/link.mjs')).rejects.toThrow(/symlinks/);
    await expect(currentRevision(dir, 'src')).rejects.toThrow(/not a regular file/);
    expect(await checkGuardedWrite(dir, 'src/a.mjs', 'B', { revision: contentSha(A) })).toEqual({
      path: 'src/a.mjs',
      created: false,
    });
    expect(await checkGuardedWrite(dir, './src/new.mjs', 'N', { ifAbsent: true })).toEqual({
      path: 'src/new.mjs',
      created: true,
    });
    await expect(checkGuardedWrite(dir, '../x', 'N', { ifAbsent: true })).rejects.toThrow();
  });
});
