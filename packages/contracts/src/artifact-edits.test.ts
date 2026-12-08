import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_EDIT_CONTENT_BYTES_MAX,
  ArtifactEditCompareQuery,
  ArtifactEditDocument,
  ArtifactEditHeadChanged,
  ArtifactEditRevision,
  ArtifactEditSave,
  ArtifactEditSaved,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const source = {
  revision: 0,
  kind: 'source',
  parentRevision: null,
  baseSha256: null,
  sha256: digest('a'),
  bytes: 4,
  authorId: null,
  savedAt: null,
} as const;
const successor = {
  revision: 1,
  kind: 'successor',
  parentRevision: 0,
  baseSha256: digest('a'),
  sha256: digest('b'),
  bytes: 5,
  authorId: id(),
  savedAt: '2026-12-08T10:00:00.000Z',
} as const;

describe('artifact edit contracts (ADR-0233, 22c)', () => {
  it('makes revision 0 the source and every successor name its parent', () => {
    expect(ArtifactEditRevision.safeParse(source).success).toBe(true);
    expect(ArtifactEditRevision.safeParse(successor).success).toBe(true);
    expect(ArtifactEditRevision.safeParse({ ...successor, parentRevision: null }).success).toBe(
      false,
    );
    expect(ArtifactEditRevision.safeParse({ ...source, kind: 'successor' }).success).toBe(false);
    expect(ArtifactEditRevision.safeParse({ ...source, revision: 2 }).success).toBe(false);
  });

  it('bounds the saved text in UTF-8 bytes, refuses NUL and unknown fields', () => {
    const base = { destinationTaskId: id(), sourceSha256: digest('a') };
    expect(ArtifactEditSave.safeParse({ ...base, content: '' }).success).toBe(true);
    expect(
      ArtifactEditSave.safeParse({ ...base, content: 'a'.repeat(ARTIFACT_EDIT_CONTENT_BYTES_MAX) })
        .success,
    ).toBe(true);
    // Two bytes per character: half the limit in characters is the whole limit in bytes.
    expect(
      ArtifactEditSave.safeParse({
        ...base,
        content: 'é'.repeat(ARTIFACT_EDIT_CONTENT_BYTES_MAX / 2 + 1),
      }).success,
    ).toBe(false);
    expect(ArtifactEditSave.safeParse({ ...base, content: 'a\u0000' }).success).toBe(false);
    expect(ArtifactEditSave.safeParse({ ...base, content: 'x', publish: true }).success).toBe(
      false,
    );
    expect(ArtifactEditSave.safeParse({ content: 'x', sourceSha256: digest('a') }).success).toBe(
      false,
    );
  });

  it('compares two revisions of one criterion selection', () => {
    const q = { position: '0', criterion: 'c', taskVersion: '2', evidenceId: id() };
    expect(ArtifactEditCompareQuery.safeParse({ ...q, base: '0', head: '3' }).success).toBe(true);
    expect(ArtifactEditCompareQuery.safeParse({ ...q, base: '0' }).success).toBe(false);
    expect(ArtifactEditCompareQuery.safeParse({ ...q, base: '-1', head: '1' }).success).toBe(false);
    expect(
      ArtifactEditCompareQuery.safeParse({ ...q, base: '0', head: '1', documentId: id() }).success,
    ).toBe(false);
  });

  it('describes explicit states and a recoverable conflict', () => {
    const doc = {
      state: 'read_only',
      reason: 'destination_read_only',
      context: {
        taskId: id(),
        taskVersion: 2,
        currentTaskVersion: 2,
        citation: 'proposed',
        transitionId: null,
        position: 0,
        criterion: 'c',
        evidenceId: id(),
      },
      source: {
        kind: 'artifact',
        artifactId: id(),
        runId: null,
        seq: null,
        path: null,
        sha256: digest('a'),
        mime: 'text/plain; charset=utf-8',
      },
      editableKind: 'markdown',
      name: null,
      destination: { taskId: id(), projectId: id() },
      documentId: id(),
      head: successor,
      revisions: [successor, source],
      canSave: false,
    };
    expect(ArtifactEditDocument.safeParse(doc).success).toBe(true);
    expect(ArtifactEditDocument.safeParse({ ...doc, state: 'published' }).success).toBe(false);
    expect(
      ArtifactEditSaved.safeParse({
        state: 'saved',
        documentId: id(),
        revision: successor,
        replayed: false,
      }).success,
    ).toBe(true);
    expect(
      ArtifactEditHeadChanged.safeParse({
        type: 'urn:aicos:problem:artifact_edit_head_changed',
        title: 'Precondition Failed',
        status: 412,
        code: 'artifact_edit_head_changed',
        detail: 'Revision 1 was saved since you opened this file.',
        correlationId: id(),
        head: successor,
        draftSha256: digest('c'),
      }).success,
    ).toBe(true);
  });
});
