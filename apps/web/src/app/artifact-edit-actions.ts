'use server';

import { z } from 'zod';
import {
  ArtifactEditComparison,
  ArtifactEditContent,
  ArtifactEditDocument,
  ArtifactEditQuery,
  ArtifactEditSave,
  ArtifactEditSaved,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 22c (ADR-0233): open, read, compare and save successor revisions of a criterion's
 * evidence. Every call forwards the criterion selection, which the API resolves and reauthorizes
 * again; nothing here grants access. Saving records a successor only: no publication, citation or
 * acceptance.
 */
export type EditDocument = z.infer<typeof ArtifactEditDocument>;
export type EditContent = z.infer<typeof ArtifactEditContent>;
export type EditComparison = z.infer<typeof ArtifactEditComparison>;
export type EditRevision = EditDocument['revisions'][number];

/** Where an edit document is addressed: the task and the criterion selection. */
export interface EditAddress {
  tenantId: string;
  taskId: string;
  selection: Record<string, string>;
}

export type Opened =
  { ok: true; doc: EditDocument; head: EditContent | null } | { ok: false; message: string };
export type Read = { ok: true; content: EditContent } | { ok: false; message: string };
export type Compared = { ok: true; comparison: EditComparison } | { ok: false; message: string };
export type Saved =
  | { ok: true; revision: EditRevision; doc: EditDocument | null }
  | { ok: false; stale: true; doc: EditDocument; head: EditContent | null; message: string }
  | { ok: false; stale: false; message: string };

const Id = z.uuid();

function address(a: EditAddress): { base: string; query: URLSearchParams } | null {
  const q = ArtifactEditQuery.safeParse(a.selection);
  if (!Id.safeParse(a.tenantId).success || !Id.safeParse(a.taskId).success || !q.success)
    return null;
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(q.data)) if (v !== undefined) query.set(k, String(v));
  return { base: `/v1/tasks/${encodeURIComponent(a.taskId)}/artifact-edits`, query };
}

const INVALID = 'This criterion selection is not valid. Reload the task.';
const why = (status: number, detail: string | undefined, fallback: string) =>
  status === 403
    ? 'You may not do this here.'
    : status === 404
      ? 'This evidence or revision is not available to you for this criterion.'
      : (detail ?? fallback);

async function readAt(a: EditAddress, n: number): Promise<Read> {
  const at = address(a);
  if (!at || !Number.isInteger(n) || n < 0) return { ok: false, message: INVALID };
  const r = await api(ArtifactEditContent, `${at.base}/revisions/${n}?${at.query}`, {
    tenantId: a.tenantId,
  });
  return r.ok
    ? { ok: true, content: r.data }
    : { ok: false, message: why(r.status, r.problem.detail, 'The revision could not be read.') };
}

export async function openEditAction(a: EditAddress): Promise<Opened> {
  const at = address(a);
  if (!at) return { ok: false, message: INVALID };
  const r = await api(ArtifactEditDocument, `${at.base}?${at.query}`, { tenantId: a.tenantId });
  if (!r.ok)
    return { ok: false, message: why(r.status, r.problem.detail, 'The file could not be opened.') };
  const doc = r.data;
  if (!doc.head) return { ok: true, doc, head: null };
  const head = await readAt(a, doc.head.revision);
  return { ok: true, doc, head: head.ok ? head.content : null };
}

export async function readRevisionAction(a: EditAddress, revision: number): Promise<Read> {
  return readAt(a, revision);
}

export async function compareEditAction(
  a: EditAddress,
  base: number,
  head: number,
): Promise<Compared> {
  const at = address(a);
  if (!at || !Number.isInteger(base) || !Number.isInteger(head) || base < 0 || head < 0)
    return { ok: false, message: INVALID };
  at.query.set('base', String(base));
  at.query.set('head', String(head));
  const r = await api(ArtifactEditComparison, `${at.base}/compare?${at.query}`, {
    tenantId: a.tenantId,
  });
  return r.ok
    ? { ok: true, comparison: r.data }
    : {
        ok: false,
        message: why(r.status, r.problem.detail, 'The revisions could not be compared.'),
      };
}

/**
 * Save `content` as the successor of `head` (the revision the person edited). `key` is the
 * idempotency key the editor keeps for this draft, so a retry after a lost reply replays the save.
 */
export async function saveEditAction(
  a: EditAddress,
  input: { head: number; sourceSha256: string; content: string; key: string },
): Promise<Saved> {
  const at = address(a);
  const body = ArtifactEditSave.safeParse({
    destinationTaskId: a.taskId,
    sourceSha256: input.sourceSha256,
    content: input.content,
  });
  if (!at || !body.success || !/^[A-Za-z0-9._:-]{8,128}$/.test(input.key) || input.head < 0)
    return {
      ok: false,
      stale: false,
      message: body.success
        ? INVALID
        : 'This text cannot be saved: it is too large or contains a NUL character.',
    };
  const r = await api(ArtifactEditSaved, `${at.base}/revisions?${at.query}`, {
    method: 'POST',
    tenantId: a.tenantId,
    body: body.data,
    ifMatch: input.head,
    idempotencyKey: input.key,
    canWriteCookies: true,
  });
  if (r.ok) {
    const again = await openEditAction(a);
    return { ok: true, revision: r.data.revision, doc: again.ok ? again.doc : null };
  }
  if (r.status === 412 && r.problem.code === 'artifact_edit_head_changed') {
    const again = await openEditAction(a);
    if (again.ok)
      return {
        ok: false,
        stale: true,
        doc: again.doc,
        head: again.head,
        message: r.problem.detail,
      };
  }
  return {
    ok: false,
    stale: false,
    message:
      r.status === 403
        ? 'Only people who can change this task can save a successor. You can still read and compare.'
        : why(r.status, r.problem.detail, 'The successor could not be saved.'),
  };
}
