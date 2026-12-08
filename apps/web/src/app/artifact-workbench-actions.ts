'use server';

import { z } from 'zod';
import {
  ArtifactWorkbench,
  ArtifactWorkbenchDraft,
  ArtifactWorkbenchDraftWrite,
  ArtifactWorkbenchRestoreReceipt,
  ArtifactWorkbenchSnapshot,
  ArtifactWorkbenchSnapshotComparison,
  ArtifactWorkbenchSnapshotCreate,
  ArtifactWorkbenchSnapshotList,
  ArtifactWorkbenchUpdate,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 22d (ADR-0233): the person's workbench in one project. Every call is forwarded to the
 * API, which re-resolves each tab's criterion selection under the caller's current access; nothing
 * here grants access. Saving a tab uses the 22c save action; restore goes through the same path.
 */
export type Workbench = z.infer<typeof ArtifactWorkbench>;
export type WorkbenchTab = Workbench['tabs'][number];
export type WorkbenchUpdate = z.infer<typeof ArtifactWorkbenchUpdate>;
export type WorkbenchDraft = z.infer<typeof ArtifactWorkbenchDraft>;
export type Snapshot = z.infer<typeof ArtifactWorkbenchSnapshot>;
export type SnapshotComparison = z.infer<typeof ArtifactWorkbenchSnapshotComparison>;
export type RestoreReceipt = z.infer<typeof ArtifactWorkbenchRestoreReceipt>;

type Fail = { ok: false; message: string };
const Id = z.uuid();
const INVALID = 'This workbench request is not valid. Reload the page.';
const why = (status: number, detail: string | undefined, fallback: string) =>
  status === 403
    ? 'Only people who can change this task can do this. You can still read.'
    : status === 404
      ? 'This is not available to you now: it was removed, or you may no longer read it.'
      : (detail ?? fallback);
const base = (tenantId: string, projectId: string) =>
  Id.safeParse(tenantId).success && Id.safeParse(projectId).success
    ? `/v1/projects/${encodeURIComponent(projectId)}/artifact-workbench`
    : null;

export async function loadWorkbenchAction(
  tenantId: string,
  projectId: string,
): Promise<{ ok: true; workbench: Workbench } | Fail> {
  const at = base(tenantId, projectId);
  if (!at) return { ok: false, message: INVALID };
  const r = await api(ArtifactWorkbench, at, { tenantId });
  return r.ok
    ? { ok: true, workbench: r.data }
    : { ok: false, message: why(r.status, r.problem.detail, 'The workbench could not be loaded.') };
}

export type LayoutResult =
  | { ok: true; workbench: Workbench }
  /** The layout changed elsewhere: nothing was changed; `workbench` is the current one. */
  | { ok: false; kind: 'changed'; workbench: Workbench | null; message: string }
  /** Closing tabs that hold drafts: ask Save, Discard draft or Cancel close. */
  | { ok: false; kind: 'dirty'; tabIds: string[]; message: string }
  | { ok: false; kind: 'error'; message: string };

export async function updateWorkbenchAction(
  tenantId: string,
  projectId: string,
  revision: number,
  update: WorkbenchUpdate,
): Promise<LayoutResult> {
  const at = base(tenantId, projectId);
  const body = ArtifactWorkbenchUpdate.safeParse(update);
  if (!at || !body.success || !Number.isInteger(revision) || revision < 0)
    return { ok: false, kind: 'error', message: INVALID };
  const r = await api(ArtifactWorkbench, at, {
    method: 'PUT',
    tenantId,
    body: body.data,
    ifMatch: revision,
    canWriteCookies: true,
  });
  if (r.ok) return { ok: true, workbench: r.data };
  if (r.status === 412) {
    const now = await api(ArtifactWorkbench, at, { tenantId });
    return {
      ok: false,
      kind: 'changed',
      workbench: now.ok ? now.data : null,
      message: r.problem.detail ?? 'Your workbench changed in another window.',
    };
  }
  if (r.status === 409 && r.problem.code === 'artifact_workbench_draft_pending') {
    return {
      ok: false,
      kind: 'dirty',
      tabIds: (r.problem.errors ?? [])
        .map((e) => e.path.replace(/^tabs\./, ''))
        .filter((x) => Id.safeParse(x).success),
      message: r.problem.detail ?? 'A tab you are closing has unsaved changes.',
    };
  }
  return {
    ok: false,
    kind: 'error',
    message: why(r.status, r.problem.detail, 'The workbench could not be saved.'),
  };
}

export async function storeDraftAction(
  tenantId: string,
  projectId: string,
  tabId: string,
  input: { baseRevision: number; content: string },
): Promise<{ ok: true; draft: WorkbenchDraft } | Fail> {
  const at = base(tenantId, projectId);
  const body = ArtifactWorkbenchDraftWrite.safeParse(input);
  if (!at || !Id.safeParse(tabId).success || !body.success)
    return {
      ok: false,
      message: body.success ? INVALID : 'This draft cannot be kept: it is too large or has NUL.',
    };
  const r = await api(ArtifactWorkbenchDraft, `${at}/tabs/${tabId}/draft`, {
    method: 'PUT',
    tenantId,
    body: body.data,
    canWriteCookies: true,
  });
  return r.ok
    ? { ok: true, draft: r.data }
    : { ok: false, message: why(r.status, r.problem.detail, 'The draft could not be kept.') };
}

export async function discardDraftAction(
  tenantId: string,
  projectId: string,
  tabId: string,
): Promise<{ ok: true } | Fail> {
  const at = base(tenantId, projectId);
  if (!at || !Id.safeParse(tabId).success) return { ok: false, message: INVALID };
  const r = await api(z.null(), `${at}/tabs/${tabId}/draft`, {
    method: 'DELETE',
    tenantId,
    canWriteCookies: true,
  });
  return r.ok
    ? { ok: true }
    : { ok: false, message: why(r.status, r.problem.detail, 'The draft could not be discarded.') };
}

export async function listSnapshotsAction(
  tenantId: string,
  projectId: string,
): Promise<{ ok: true; items: Snapshot[] } | Fail> {
  const at = base(tenantId, projectId);
  if (!at) return { ok: false, message: INVALID };
  const r = await api(ArtifactWorkbenchSnapshotList, `${at}/snapshots`, { tenantId });
  return r.ok
    ? { ok: true, items: r.data.items }
    : { ok: false, message: why(r.status, r.problem.detail, 'Snapshots could not be listed.') };
}

export async function createSnapshotAction(
  tenantId: string,
  projectId: string,
  input: { tabId: string; revision: number; name: string },
): Promise<{ ok: true; snapshot: Snapshot } | Fail> {
  const at = base(tenantId, projectId);
  const body = ArtifactWorkbenchSnapshotCreate.safeParse(input);
  if (!at || !body.success) return { ok: false, message: 'Name the snapshot (1–120 characters).' };
  const r = await api(ArtifactWorkbenchSnapshot, `${at}/snapshots`, {
    method: 'POST',
    tenantId,
    body: body.data,
    canWriteCookies: true,
  });
  return r.ok
    ? { ok: true, snapshot: r.data }
    : { ok: false, message: why(r.status, r.problem.detail, 'The snapshot could not be taken.') };
}

export async function compareSnapshotAction(
  tenantId: string,
  projectId: string,
  snapshotId: string,
): Promise<{ ok: true; comparison: SnapshotComparison } | Fail> {
  const at = base(tenantId, projectId);
  if (!at || !Id.safeParse(snapshotId).success) return { ok: false, message: INVALID };
  const r = await api(
    ArtifactWorkbenchSnapshotComparison,
    `${at}/snapshots/${snapshotId}/compare`,
    {
      tenantId,
    },
  );
  return r.ok
    ? { ok: true, comparison: r.data }
    : {
        ok: false,
        message: why(r.status, r.problem.detail, 'The snapshot could not be compared.'),
      };
}

export type Restored =
  | { ok: true; receipt: RestoreReceipt }
  /** The head moved since the comparison: nothing was written; compare again. */
  | { ok: false; stale: true; message: string }
  | { ok: false; stale: false; message: string };

/** Restore a compared snapshot against the head it was compared with (`head`). */
export async function restoreSnapshotAction(
  tenantId: string,
  projectId: string,
  input: { snapshotId: string; head: number; snapshotSha256: string; key: string },
): Promise<Restored> {
  const at = base(tenantId, projectId);
  if (
    !at ||
    !Id.safeParse(input.snapshotId).success ||
    !Number.isInteger(input.head) ||
    input.head < 0 ||
    !/^[A-Za-z0-9._:-]{8,128}$/.test(input.key)
  )
    return { ok: false, stale: false, message: INVALID };
  const r = await api(
    ArtifactWorkbenchRestoreReceipt,
    `${at}/snapshots/${input.snapshotId}/restore`,
    {
      method: 'POST',
      tenantId,
      body: { snapshotSha256: input.snapshotSha256 },
      ifMatch: input.head,
      idempotencyKey: input.key,
      canWriteCookies: true,
    },
  );
  if (r.ok) return { ok: true, receipt: r.data };
  if (r.status === 412)
    return {
      ok: false,
      stale: true,
      message: r.problem.detail ?? 'Someone saved since you compared. Compare again.',
    };
  return {
    ok: false,
    stale: false,
    message: why(r.status, r.problem.detail, 'The snapshot could not be restored.'),
  };
}
