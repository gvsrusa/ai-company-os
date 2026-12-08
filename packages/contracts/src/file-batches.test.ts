import { describe, expect, it } from 'vitest';
import {
  FileBatchCreate,
  FileBatchPath,
  FileBatchPublish,
  FileBatchReceiptReport,
  FolderWriteOptIn,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

describe('file batch contracts', () => {
  it('accepts only relative paths inside the folder', () => {
    for (const ok of ['a.md', 'docs/a b.md', 'docs/.hidden', 'docs/..x'])
      expect(FileBatchPath.safeParse(ok).success, ok).toBe(true);
    for (const bad of [
      '',
      '/etc/passwd',
      'docs/',
      'a//b',
      '../x',
      'a/./b',
      'a/../b',
      'a\\b',
      'a\nb',
    ])
      expect(FileBatchPath.safeParse(bad).success, bad).toBe(false);
  });

  it('shapes move, merge and delete operations', () => {
    const create = (operations: object[]) =>
      FileBatchCreate.safeParse({ title: 'Tidy', operations }).success;
    expect(create([{ kind: 'move', sources: ['a'], destination: 'b' }])).toBe(true);
    expect(create([{ kind: 'merge', sources: ['a', 'b'], destination: 'c' }])).toBe(true);
    expect(create([{ kind: 'delete', sources: ['a'] }])).toBe(true);
    expect(create([{ kind: 'move', sources: ['a', 'b'], destination: 'c' }])).toBe(false);
    expect(create([{ kind: 'move', sources: ['a'] }])).toBe(false);
    expect(create([{ kind: 'delete', sources: ['a'], destination: 'b' }])).toBe(false);
    expect(create([{ kind: 'copy', sources: ['a'], destination: 'b' }])).toBe(false);
    expect(create([])).toBe(false);
    expect(
      FileBatchCreate.safeParse({
        title: ' Tidy',
        operations: [{ kind: 'delete', sources: ['a'] }],
      }).success,
    ).toBe(false);
  });

  it('publishes a reviewed manifest with optional confirmations, nothing else', () => {
    const op = id();
    expect(FileBatchPublish.safeParse({ manifestDigest: digest, operations: [op] }).success).toBe(
      true,
    );
    expect(
      FileBatchPublish.safeParse({
        manifestDigest: digest,
        operations: [op],
        confirmations: [{ operationId: op, name: 'a.md' }],
      }).success,
    ).toBe(true);
    expect(FileBatchPublish.safeParse({ manifestDigest: 'abc', operations: [op] }).success).toBe(
      false,
    );
    expect(FileBatchPublish.safeParse({ manifestDigest: digest, operations: [] }).success).toBe(
      false,
    );
    expect(
      FileBatchPublish.safeParse({ manifestDigest: digest, operations: [op], force: true }).success,
    ).toBe(false);
    expect(FolderWriteOptIn.safeParse({ dedicated: 'yes' }).success).toBe(false);
  });

  it('never accepts a pending receipt from an installation', () => {
    const receipt = (status: string) =>
      FileBatchReceiptReport.safeParse({
        leaseId: id(),
        receipt: { operationId: id(), status, destinationAfter: 'absent', reason: null },
      }).success;
    expect(receipt('applied')).toBe(true);
    expect(receipt('needs_inspection')).toBe(true);
    expect(receipt('pending')).toBe(false);
  });
});
