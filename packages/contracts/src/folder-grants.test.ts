import { describe, expect, it } from 'vitest';
import {
  FolderReadRequest,
  FolderRootRegistration,
  ProjectFolderGrantUpdate,
  TaskFolderPinCreate,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

describe('folder grant contracts', () => {
  it('registers a root by generation and a plain label only', () => {
    expect(FolderRootRegistration.safeParse({ generation: 1, label: 'Docs' }).success).toBe(true);
    expect(FolderRootRegistration.safeParse({ generation: 0, label: 'Docs' }).success).toBe(false);
    expect(FolderRootRegistration.safeParse({ generation: 1, label: ' Docs' }).success).toBe(false);
    expect(FolderRootRegistration.safeParse({ generation: 1, label: 'a\nb' }).success).toBe(false);
    expect(
      FolderRootRegistration.safeParse({ generation: 1, label: 'Docs', path: '/home' }).success,
    ).toBe(false);
  });

  it('asks for exactly one kind of read', () => {
    expect(FolderReadRequest.safeParse({ kind: 'manifest' }).success).toBe(true);
    expect(
      FolderReadRequest.safeParse({ kind: 'preview', manifestId: id(), entryId: id() }).success,
    ).toBe(true);
    expect(FolderReadRequest.safeParse({ kind: 'preview', manifestId: id() }).success).toBe(false);
    expect(FolderReadRequest.safeParse({ kind: 'pinned', pinId: id() }).success).toBe(true);
    expect(FolderReadRequest.safeParse({ kind: 'manifest', path: '../etc' }).success).toBe(false);
  });

  it('grants read access only and pins by digest', () => {
    expect(ProjectFolderGrantUpdate.safeParse({ access: 'read' }).success).toBe(true);
    expect(ProjectFolderGrantUpdate.safeParse({ access: 'write' }).success).toBe(false);
    expect(TaskFolderPinCreate.safeParse({ readId: id(), entryId: id(), digest }).success).toBe(
      true,
    );
    expect(
      TaskFolderPinCreate.safeParse({ readId: id(), entryId: id(), digest: 'sha256:x' }).success,
    ).toBe(false);
  });
});
