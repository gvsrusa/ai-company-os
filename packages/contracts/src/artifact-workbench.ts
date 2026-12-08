import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { ArtifactSourceRevision } from './artifact-derivatives.js';
import {
  ARTIFACT_EDIT_CONTENT_BYTES_MAX,
  ARTIFACT_EDIT_KINDS,
  ARTIFACT_EDIT_STATES,
  ArtifactEditRevision,
} from './artifact-edits.js';
import { RunFileDiff } from './run-files.js';

/**
 * Cowork 22d (ADR-0233 addendum): a personal artifact workbench per person and project.
 *
 * Tabs (pinned or not) sit in a primary and an optional secondary pane. Each tab has its own ID and
 * keeps the full 22a criterion selection it was opened with, so two tabs of the same file name at
 * distinct revisions are addressed independently. The API re-resolves every tab, snapshot,
 * comparison and restore under the caller's current access; a tab that can no longer be read keeps
 * its place but withholds its source and draft. A draft is the person's recoverable buffer; closing
 * a tab that holds one needs an explicit decision: **Save**, **Discard draft** or **Cancel close**.
 * Restore submits a snapshot's bytes to the 22c save path against the head the person compared
 * with: a changed head returns the current head and keeps the person's draft.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** Most tabs in one workbench, both panes. */
export const ARTIFACT_WORKBENCH_TABS_MAX = 12;
/** Most snapshots listed, newest first. */
export const ARTIFACT_WORKBENCH_SNAPSHOTS_LISTED = 25;
/** A draft untouched this long is no longer served, then purged. */
export const ARTIFACT_WORKBENCH_DRAFT_DAYS = 30;
export const ARTIFACT_WORKBENCH_PANES = ['primary', 'secondary'] as const;
export const ARTIFACT_WORKBENCH_SPLITS = ['single', 'split'] as const;
/** The three answers to closing a tab with unsaved changes. */
export const ARTIFACT_WORKBENCH_CLOSE_DECISIONS = [
  'save',
  'discard_draft',
  'cancel_close',
] as const;
/** The tab states: the 22c document states. */
export const ARTIFACT_WORKBENCH_TAB_STATES = ARTIFACT_EDIT_STATES;

/** A stored criterion selection (the 22a query fields, as JSON). */
export const ArtifactWorkbenchSelection = z
  .object({
    position: z.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.number().int().min(1).max(2_147_483_647).nullable().optional(),
    transitionId: Uuid.nullable().optional(),
    evidenceId: Uuid.nullable().optional(),
  })
  .strict()
  .refine((q) => (q.taskVersion == null) !== (q.transitionId == null), {
    message: 'Give exactly one of taskVersion or transitionId.',
    path: ['taskVersion'],
  })
  .refine((q) => q.transitionId != null || q.evidenceId != null, {
    message: 'A live selection names the evidence.',
    path: ['evidenceId'],
  })
  .meta({ id: 'ArtifactWorkbenchSelection' });

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const EditText = z
  .string()
  .refine((s) => utf8Bytes(s) <= ARTIFACT_EDIT_CONTENT_BYTES_MAX, {
    message: `At most ${ARTIFACT_EDIT_CONTENT_BYTES_MAX} bytes of UTF-8 text.`,
  })
  .refine((s) => !s.includes('\u0000'), { message: 'Text cannot contain NUL.' });

/** A tab's recoverable draft: the revision it started from, the head seen when stored, its text. */
export const ArtifactWorkbenchDraft = z
  .object({
    baseRevision: z.number().int().nonnegative(),
    baseSha256: Sha256,
    headRevision: z.number().int().nonnegative(),
    sha256: Sha256,
    bytes: z.number().int().nonnegative(),
    /** Increments on every store (last write wins). */
    revision: z.number().int().positive(),
    updatedAt: Timestamp,
    /** Untrusted text: shown as editor text, never rendered. */
    text: z.string(),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchDraft' });

export const ArtifactWorkbenchTab = z
  .object({
    tabId: Uuid,
    pane: z.enum(ARTIFACT_WORKBENCH_PANES),
    pinned: z.boolean(),
    taskId: Uuid,
    selection: ArtifactWorkbenchSelection,
    /** Re-resolved now; `stale` when the selection resolves to other bytes than it was opened on. */
    state: z.enum(ARTIFACT_WORKBENCH_TAB_STATES),
    reason: z.string().nullable(),
    /** Null unless readable now. */
    source: ArtifactSourceRevision.nullable(),
    editableKind: z.enum(ARTIFACT_EDIT_KINDS).nullable(),
    name: z.string().nullable(),
    documentId: Uuid.nullable(),
    head: ArtifactEditRevision.nullable(),
    canSave: z.boolean(),
    /** The edit revision this tab shows (0 is the reviewed source). */
    selectedRevision: z.number().int().nonnegative(),
    /** Null unless readable now. */
    draft: ArtifactWorkbenchDraft.nullable(),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchTab' });

/** The caller's workbench in one project. `revision` 0 means none was saved yet. */
export const ArtifactWorkbench = z
  .object({
    projectId: Uuid,
    /** The layout revision: send it as If-Match to update. */
    revision: z.number().int().nonnegative(),
    split: z.enum(ARTIFACT_WORKBENCH_SPLITS),
    active: z.object({ primary: Uuid.nullable(), secondary: Uuid.nullable() }).strict(),
    tabs: z.array(ArtifactWorkbenchTab).max(ARTIFACT_WORKBENCH_TABS_MAX),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbench' });

export const ArtifactWorkbenchTabInput = z
  .object({
    /** Chosen by the client for a new tab; a tab keeps its ID and selection for life. */
    tabId: Uuid,
    pane: z.enum(ARTIFACT_WORKBENCH_PANES),
    pinned: z.boolean(),
    taskId: Uuid,
    selection: ArtifactWorkbenchSelection,
    selectedRevision: z.number().int().min(0).max(100_000),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchTabInput' });

/**
 * Replace the layout (If-Match: the layout revision, `"0"` for none). Closing a tab that holds a
 * draft needs its ID in `discardDrafts`; otherwise 409 `artifact_workbench_draft_pending` and
 * nothing changes.
 */
export const ArtifactWorkbenchUpdate = z
  .object({
    split: z.enum(ARTIFACT_WORKBENCH_SPLITS),
    active: z.object({ primary: Uuid.nullable(), secondary: Uuid.nullable() }).strict(),
    tabs: z.array(ArtifactWorkbenchTabInput).max(ARTIFACT_WORKBENCH_TABS_MAX),
    discardDrafts: z.array(Uuid).max(ARTIFACT_WORKBENCH_TABS_MAX).optional(),
  })
  .strict()
  .refine((u) => new Set(u.tabs.map((t) => t.tabId)).size === u.tabs.length, {
    message: 'Each tab appears once.',
    path: ['tabs'],
  })
  .refine(
    (u) =>
      ARTIFACT_WORKBENCH_PANES.every((p) => {
        const a = u.active[p];
        return a === null || u.tabs.some((t) => t.tabId === a && t.pane === p);
      }),
    { message: 'The active tab of a pane must be one of its tabs.', path: ['active'] },
  )
  .meta({ id: 'ArtifactWorkbenchUpdate' });

/** 412 `artifact_workbench_layout_changed`: nothing changed; the current layout is returned. */
export const ArtifactWorkbenchLayoutChanged = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.literal(412),
    code: z.literal('artifact_workbench_layout_changed'),
    detail: z.string(),
    correlationId: Uuid,
    workbench: ArtifactWorkbench,
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchLayoutChanged' });

/** Store a tab's draft (`task.write`; the tab must be editable now). */
export const ArtifactWorkbenchDraftWrite = z
  .object({
    baseRevision: z.number().int().min(0).max(100_000),
    content: EditText,
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchDraftWrite' });

export const ArtifactWorkbenchSnapshotCreate = z
  .object({
    tabId: Uuid,
    revision: z.number().int().min(0).max(100_000),
    name: z.string().trim().min(1).max(120),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchSnapshotCreate' });

/** An immutable named reference to one source (revision 0) or successor revision. */
export const ArtifactWorkbenchSnapshot = z
  .object({
    snapshotId: Uuid,
    name: z.string(),
    taskId: Uuid,
    selection: ArtifactWorkbenchSelection,
    state: z.enum(ARTIFACT_WORKBENCH_TAB_STATES),
    reason: z.string().nullable(),
    source: ArtifactSourceRevision.nullable(),
    /** Null for revision 0 (the reviewed source itself). */
    documentId: Uuid.nullable(),
    revision: z.number().int().nonnegative(),
    sha256: Sha256,
    bytes: z.number().int().nonnegative(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchSnapshot' });

export const ArtifactWorkbenchSnapshotList = z
  .object({ items: z.array(ArtifactWorkbenchSnapshot).max(ARTIFACT_WORKBENCH_SNAPSHOTS_LISTED) })
  .strict()
  .meta({ id: 'ArtifactWorkbenchSnapshotList' });

export const ArtifactWorkbenchSnapshotContent = z
  .object({
    snapshot: ArtifactWorkbenchSnapshot,
    revision: ArtifactEditRevision,
    editableKind: z.enum(ARTIFACT_EDIT_KINDS),
    text: z.string(),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchSnapshotContent' });

/** The snapshot (`historical`) compared with the current head; restore with the head as If-Match. */
export const ArtifactWorkbenchSnapshotComparison = z
  .object({
    snapshot: ArtifactWorkbenchSnapshot,
    historical: ArtifactEditRevision,
    head: ArtifactEditRevision,
    identical: z.boolean(),
    diff: RunFileDiff.nullable(),
  })
  .strict()
  .meta({ id: 'ArtifactWorkbenchSnapshotComparison' });

/**
 * Restore (`task.write`; If-Match: the head compared with; an Idempotency-Key). `snapshotSha256`
 * confirms the bytes that were compared. A changed head is 412 `artifact_edit_head_changed`.
 */
export const ArtifactWorkbenchRestore = z
  .object({ snapshotSha256: Sha256 })
  .strict()
  .meta({ id: 'ArtifactWorkbenchRestore' });

const RevisionRef = z.object({ revision: z.number().int().nonnegative(), sha256: Sha256 }).strict();

/** The restore receipt: the snapshot, the historical revision, the checked head and the outcome. */
export const ArtifactWorkbenchRestoreReceipt = z
  .object({
    /** `restored`: a new successor was saved; `unchanged`: the head already held these bytes. */
    state: z.enum(['restored', 'unchanged']),
    receiptId: Uuid,
    snapshotId: Uuid,
    historical: RevisionRef,
    checkedHead: RevisionRef,
    documentId: Uuid.nullable(),
    successor: ArtifactEditRevision.nullable(),
    replayed: z.boolean(),
    restoredAt: Timestamp,
  })
  .strict()
  .refine((r) => (r.state === 'restored') === (r.successor !== null), {
    message: 'A restored receipt names its successor; an unchanged one names none.',
  })
  .refine((r) => r.successor === null || r.successor.parentRevision === r.checkedHead.revision, {
    message: 'The successor follows the checked head.',
  })
  .meta({ id: 'ArtifactWorkbenchRestoreReceipt' });

type Tab = z.infer<typeof ArtifactWorkbenchTab>;

/** Whether closing this tab, holding `buffer` (or its stored draft), needs a close decision. */
export function closeNeedsDecision(tab: Pick<Tab, 'draft'>, dirtyBuffer: boolean): boolean {
  return dirtyBuffer || tab.draft !== null;
}

/** A human label for a tab: its file name and revision, so same-name tabs stay distinguishable. */
export function tabLabel(tab: Pick<Tab, 'name' | 'source' | 'selectedRevision' | 'state'>) {
  const name = tab.name ?? (tab.source ? 'Stored artifact' : 'Unavailable evidence');
  const write = tab.source?.seq != null ? ` (write ${tab.source.seq})` : '';
  const rev = tab.selectedRevision === 0 ? 'source' : `rev ${tab.selectedRevision}`;
  return `${name}${write} · ${rev}`;
}
