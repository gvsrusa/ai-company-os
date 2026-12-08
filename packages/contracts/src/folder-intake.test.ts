import { describe, expect, it } from 'vitest';
import {
  FOLDER_INTAKE_ITEM_BYTES,
  FileBatchProposedOperation,
  FolderExplorerQuery,
  FolderIntakeCreate,
  FolderTransferCreate,
} from './index.js';

const digest = `sha256:${'a'.repeat(64)}`;
const root = '00000000-0000-4000-8000-000000000001';
const item = { name: 'brief.txt', observedType: 'text/plain', sizeBytes: 3, digest };

describe('folder intake contracts (ADR-0219 addendum)', () => {
  it('binds a destination to project saves only', () => {
    const base = { rootHandle: root, items: [item] };
    expect(
      FolderIntakeCreate.safeParse({ ...base, intent: 'attachment', destination: null }).success,
    ).toBe(true);
    expect(
      FolderIntakeCreate.safeParse({ ...base, intent: 'project_save', destination: 'inbox' })
        .success,
    ).toBe(true);
    expect(
      FolderIntakeCreate.safeParse({ ...base, intent: 'attachment', destination: 'inbox' }).success,
    ).toBe(false);
    expect(
      FolderIntakeCreate.safeParse({ ...base, intent: 'project_save', destination: null }).success,
    ).toBe(false);
  });

  it('refuses oversized, traversing and extra-keyed declarations', () => {
    const declare = (i: object, extra: object = {}) =>
      FolderIntakeCreate.safeParse({
        rootHandle: root,
        intent: 'attachment',
        destination: null,
        items: [{ ...item, ...i }],
        ...extra,
      }).success;
    expect(declare({ sizeBytes: FOLDER_INTAKE_ITEM_BYTES + 1 })).toBe(false);
    expect(declare({ name: '../up.txt' })).toBe(false);
    expect(declare({ name: 'a/b.txt' })).toBe(true);
    expect(declare({ name: `${'d/'.repeat(8)}deep.txt` })).toBe(false);
    expect(declare({}, { tenantId: root })).toBe(false);
  });

  it('keeps import and copy out of hand-proposed batches', () => {
    for (const kind of ['import', 'copy'])
      expect(
        FileBatchProposedOperation.safeParse({ kind, sources: ['a.txt'], destination: 'b.txt' })
          .success,
      ).toBe(false);
    const copy = (k: string) =>
      FolderTransferCreate.safeParse({
        title: 'Copy',
        kind: k,
        source: { rootHandle: root, path: 'a.txt' },
        destination: { rootHandle: root, path: 'b.txt' },
      }).success;
    expect(copy('copy')).toBe(true);
    expect(copy('move')).toBe(false);
  });

  it('accepts only bounded, printable explorer queries', () => {
    expect(FolderExplorerQuery.safeParse({ q: 'report' }).success).toBe(true);
    expect(FolderExplorerQuery.safeParse({ q: 'a\u0000b' }).success).toBe(false);
    expect(FolderExplorerQuery.safeParse({ q: 'x'.repeat(101) }).success).toBe(false);
    expect(FolderExplorerQuery.safeParse({ projectId: root }).success).toBe(false);
  });
});
