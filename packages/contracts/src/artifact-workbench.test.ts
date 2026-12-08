import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_EDIT_CONTENT_BYTES_MAX,
  ARTIFACT_WORKBENCH_CLOSE_DECISIONS,
  ARTIFACT_WORKBENCH_TABS_MAX,
  ArtifactWorkbench,
  ArtifactWorkbenchDraftWrite,
  ArtifactWorkbenchRestore,
  ArtifactWorkbenchRestoreReceipt,
  ArtifactWorkbenchSelection,
  ArtifactWorkbenchSnapshotCreate,
  ArtifactWorkbenchUpdate,
  closeNeedsDecision,
  tabLabel,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const sel = { position: 2, criterion: 'Totals match', taskVersion: 3, evidenceId: id() };
const tabIn = (over: Record<string, unknown> = {}) => ({
  tabId: id(),
  pane: 'primary',
  pinned: true,
  taskId: id(),
  selection: sel,
  selectedRevision: 0,
  ...over,
});
const successor = (n: number) => ({
  revision: n,
  kind: 'successor',
  parentRevision: n - 1,
  baseSha256: digest('a'),
  sha256: digest('b'),
  bytes: 5,
  authorId: id(),
  savedAt: '2026-12-08T10:00:00.000Z',
});

describe('artifact workbench contracts (ADR-0233, 22d)', () => {
  it('stores the full 22a selection: one of taskVersion or transitionId, evidence when live', () => {
    expect(ArtifactWorkbenchSelection.safeParse(sel).success).toBe(true);
    expect(
      ArtifactWorkbenchSelection.safeParse({
        position: 0,
        criterion: 'x',
        taskVersion: null,
        transitionId: id(),
        evidenceId: null,
      }).success,
    ).toBe(true);
    for (const bad of [
      { ...sel, transitionId: id() },
      { position: 0, criterion: 'x', taskVersion: 1 },
      { ...sel, criterion: '' },
      { ...sel, sha256: digest('a') },
    ])
      expect(ArtifactWorkbenchSelection.safeParse(bad).success).toBe(false);
  });

  it('addresses tabs independently and checks the layout', () => {
    const a = tabIn();
    const b = tabIn({ pane: 'secondary', pinned: false, selectedRevision: 2 });
    const ok = {
      split: 'split',
      active: { primary: a.tabId, secondary: b.tabId },
      tabs: [a, b],
    };
    expect(ArtifactWorkbenchUpdate.safeParse(ok).success).toBe(true);
    expect(ArtifactWorkbenchUpdate.safeParse({ ...ok, tabs: [a, a] }).success).toBe(false);
    expect(
      ArtifactWorkbenchUpdate.safeParse({ ...ok, active: { primary: b.tabId, secondary: null } })
        .success,
    ).toBe(false);
    expect(
      ArtifactWorkbenchUpdate.safeParse({
        ...ok,
        tabs: Array.from({ length: ARTIFACT_WORKBENCH_TABS_MAX + 1 }, () => tabIn()),
        active: { primary: null, secondary: null },
      }).success,
    ).toBe(false);
    expect(ArtifactWorkbenchUpdate.safeParse({ ...ok, publish: true }).success).toBe(false);
    expect(ArtifactWorkbenchUpdate.safeParse({ ...ok, discardDrafts: [a.tabId] }).success).toBe(
      true,
    );
  });

  it('bounds drafts and snapshots', () => {
    expect(ArtifactWorkbenchDraftWrite.safeParse({ baseRevision: 0, content: 'x' }).success).toBe(
      true,
    );
    expect(
      ArtifactWorkbenchDraftWrite.safeParse({
        baseRevision: 0,
        content: 'a'.repeat(ARTIFACT_EDIT_CONTENT_BYTES_MAX + 1),
      }).success,
    ).toBe(false);
    expect(
      ArtifactWorkbenchDraftWrite.safeParse({ baseRevision: 0, content: 'a\u0000' }).success,
    ).toBe(false);
    expect(
      ArtifactWorkbenchSnapshotCreate.safeParse({ tabId: id(), revision: 1, name: ' ' }).success,
    ).toBe(false);
    expect(
      ArtifactWorkbenchSnapshotCreate.safeParse({ tabId: id(), revision: 1, name: 'Before' })
        .success,
    ).toBe(true);
    expect(ArtifactWorkbenchRestore.safeParse({ snapshotSha256: 'sha256:x' }).success).toBe(false);
  });

  it('binds a restore receipt to the checked head and its successor', () => {
    const base = {
      receiptId: id(),
      snapshotId: id(),
      historical: { revision: 1, sha256: digest('c') },
      checkedHead: { revision: 2, sha256: digest('d') },
      documentId: id(),
      replayed: false,
      restoredAt: '2026-12-08T10:00:00.000Z',
    };
    expect(
      ArtifactWorkbenchRestoreReceipt.safeParse({
        ...base,
        state: 'restored',
        successor: successor(3),
      }).success,
    ).toBe(true);
    // A successor that does not follow the checked head is not a valid receipt.
    expect(
      ArtifactWorkbenchRestoreReceipt.safeParse({
        ...base,
        state: 'restored',
        successor: successor(5),
      }).success,
    ).toBe(false);
    expect(
      ArtifactWorkbenchRestoreReceipt.safeParse({ ...base, state: 'unchanged', successor: null })
        .success,
    ).toBe(true);
    expect(
      ArtifactWorkbenchRestoreReceipt.safeParse({ ...base, state: 'restored', successor: null })
        .success,
    ).toBe(false);
  });

  it('defines the three close decisions and labels same-name tabs apart', () => {
    expect(ARTIFACT_WORKBENCH_CLOSE_DECISIONS).toEqual(['save', 'discard_draft', 'cancel_close']);
    expect(closeNeedsDecision({ draft: null }, false)).toBe(false);
    expect(closeNeedsDecision({ draft: null }, true)).toBe(true);
    const src = (seq: number) => ({
      kind: 'run_file' as const,
      artifactId: id(),
      runId: id(),
      seq,
      path: 'docs/plan.md',
      sha256: digest('a'),
      mime: 'text/plain; charset=utf-8',
    });
    const one = tabLabel({
      name: 'docs/plan.md',
      source: src(30),
      selectedRevision: 0,
      state: 'editable',
    });
    const two = tabLabel({
      name: 'docs/plan.md',
      source: src(31),
      selectedRevision: 2,
      state: 'editable',
    });
    expect(one).toBe('docs/plan.md (write 30) · source');
    expect(two).toBe('docs/plan.md (write 31) · rev 2');
    expect(
      ArtifactWorkbench.safeParse({
        projectId: id(),
        revision: 0,
        split: 'single',
        active: { primary: null, secondary: null },
        tabs: [],
      }).success,
    ).toBe(true);
  });
});
