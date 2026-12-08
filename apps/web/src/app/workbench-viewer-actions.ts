'use server';

import { z } from 'zod';
import {
  ArtifactDerivativeQuery,
  HtmlExcerptAttached,
  HtmlExcerptPreview,
  HtmlExcerptPreviewRequest,
  SessionRecent,
  WorkbenchViewerDerivative,
  WorkbenchViewerPage,
  WorkbenchViewerProfile,
  type HtmlBlocksPage,
  type ViewerBlock,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 22e: qualified viewers and the reviewed HTML excerpt, through the authenticated BFF. The
 * API resolves and reauthorizes the criterion selection on every call; these actions only forward
 * it and never send text or HTML of their own.
 */
const Id = z.uuid();
type Selection = Record<string, string>;

export type ViewerResult =
  | {
      ok: true;
      derivative: WorkbenchViewerDerivative;
      blocks: ViewerBlock[];
      html: HtmlBlocksPage['blocks'];
    }
  | { ok: false; status: number; message: string };

function selectionQuery(selection: Selection) {
  const q = ArtifactDerivativeQuery.safeParse(selection);
  if (!q.success) return null;
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q.data)) if (v !== undefined) s.set(k, String(v));
  return s;
}

const refusal = (status: number, detail: string | undefined, fallback: string) =>
  status === 403
    ? 'You may read this evidence but not do this. Ask a reviewer.'
    : status === 404
      ? 'This evidence is no longer available for this criterion.'
      : (detail ?? fallback);

/**
 * Find (or, with `render`, render) a profile's derivative and read every page, each bound to the
 * digest the manifest showed.
 */
export async function loadViewerAction(input: {
  tenantId: string;
  taskId: string;
  selection: Selection;
  profile: string;
  render: boolean;
}): Promise<ViewerResult> {
  const profile = WorkbenchViewerProfile.safeParse(input.profile);
  const q = selectionQuery(input.selection);
  if (
    !Id.safeParse(input.tenantId).success ||
    !Id.safeParse(input.taskId).success ||
    !q ||
    !profile.success
  )
    return { ok: false, status: 400, message: 'This selection is not valid. Reload the task.' };
  const base = `/v1/tasks/${encodeURIComponent(input.taskId)}/artifact-derivatives/profiles/${profile.data}`;
  const d = await api(WorkbenchViewerDerivative, `${base}?${q}`, {
    method: input.render ? 'POST' : 'GET',
    tenantId: input.tenantId,
    canWriteCookies: input.render,
  });
  if (!d.ok)
    return {
      ok: false,
      status: d.status,
      message: refusal(d.status, d.problem.detail, 'The viewer could not be opened.'),
    };
  const blocks: ViewerBlock[] = [];
  const html: HtmlBlocksPage['blocks'] = [];
  for (const p of d.data.state === 'available' ? d.data.pages : []) {
    const pq = new URLSearchParams(q);
    pq.set('sha256', p.sha256);
    const r = await api(WorkbenchViewerPage, `${base}/pages/${p.page}?${pq}`, {
      tenantId: input.tenantId,
    });
    if (!r.ok)
      return {
        ok: false,
        status: r.status,
        message: refusal(r.status, r.problem.detail, 'A page could not be read.'),
      };
    if (r.data.block) blocks.push(r.data.block);
    if (r.data.html) html.push(...r.data.html.blocks);
  }
  return { ok: true, derivative: d.data, blocks, html };
}

export type Destinations =
  { ok: true; items: { id: string; title: string }[] } | { ok: false; message: string };

/** The caller's conversations in the task's project (the only possible destinations). */
export async function listDestinationsAction(input: {
  tenantId: string;
  projectId: string;
}): Promise<Destinations> {
  if (!Id.safeParse(input.tenantId).success || !Id.safeParse(input.projectId).success)
    return { ok: false, message: 'This project is not valid. Reload the task.' };
  const r = await api(
    SessionRecent,
    `/v1/projects/${encodeURIComponent(input.projectId)}/cowork-sessions?limit=50`,
    { tenantId: input.tenantId },
  );
  if (!r.ok)
    return { ok: false, message: r.problem.detail ?? 'Conversations could not be listed.' };
  return { ok: true, items: r.data.items.map((s) => ({ id: s.id, title: s.title })) };
}

export type ExcerptPreviewResult =
  | { ok: true; preview: HtmlExcerptPreview }
  | { ok: false; status: number; code: string | null; message: string };

export async function previewExcerptAction(input: {
  tenantId: string;
  taskId: string;
  selection: Selection;
  range: { start: number; end: number };
  sessionId: string;
}): Promise<ExcerptPreviewResult> {
  const q = selectionQuery(input.selection);
  const body = HtmlExcerptPreviewRequest.safeParse({
    range: input.range,
    destination: { kind: 'session', sessionId: input.sessionId },
  });
  if (
    !Id.safeParse(input.tenantId).success ||
    !Id.safeParse(input.taskId).success ||
    !q ||
    !body.success
  )
    return {
      ok: false,
      status: 400,
      code: null,
      message: 'Choose 1 to 50 blocks and a conversation.',
    };
  const r = await api(
    HtmlExcerptPreview,
    `/v1/tasks/${encodeURIComponent(input.taskId)}/html-excerpts/preview?${q}`,
    { method: 'POST', tenantId: input.tenantId, body: body.data },
  );
  if (r.ok) return { ok: true, preview: r.data };
  return {
    ok: false,
    status: r.status,
    code: r.problem.code ?? null,
    message: refusal(r.status, r.problem.detail, 'The excerpt could not be reviewed.'),
  };
}

export type AttachResult =
  | { ok: true; replayed: boolean; sessionId: string }
  | { ok: false; status: number; code: string | null; message: string };

/** Confirm exactly a reviewed excerpt. `clientRequestId` stays the same across retries. */
export async function attachExcerptAction(input: {
  tenantId: string;
  taskId: string;
  selection: Selection;
  clientRequestId: string;
  preview: HtmlExcerptPreview;
}): Promise<AttachResult> {
  const p = HtmlExcerptPreview.safeParse(input.preview);
  const sel = ArtifactDerivativeQuery.safeParse(input.selection);
  if (
    !Id.safeParse(input.tenantId).success ||
    !Id.safeParse(input.taskId).success ||
    !Id.safeParse(input.clientRequestId).success ||
    !p.success ||
    !sel.success
  )
    return { ok: false, status: 400, code: null, message: 'Review the excerpt again.' };
  const sid = p.data.destination.sessionId;
  const r = await api(
    HtmlExcerptAttached,
    `/v1/cowork-sessions/${encodeURIComponent(sid)}/html-excerpts`,
    {
      method: 'POST',
      tenantId: input.tenantId,
      canWriteCookies: true,
      body: {
        clientRequestId: input.clientRequestId,
        taskId: input.taskId,
        selection: sel.data,
        range: p.data.range,
        recipientRevision: p.data.destination.recipientRevision,
        expiresAt: p.data.expiresAt,
        disclosureDigest: p.data.disclosureDigest,
      },
    },
  );
  if (r.ok) return { ok: true, replayed: r.data.replayed, sessionId: sid };
  return {
    ok: false,
    status: r.status,
    code: r.problem.code ?? null,
    message: refusal(r.status, r.problem.detail, 'The excerpt was not attached.'),
  };
}
