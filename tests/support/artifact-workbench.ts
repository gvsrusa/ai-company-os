import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  ArtifactWorkbench,
  ArtifactWorkbenchDraft,
  ArtifactWorkbenchRestoreReceipt,
  ArtifactWorkbenchSnapshot,
  ArtifactWorkbenchSnapshotComparison,
  ArtifactWorkbenchSnapshotContent,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { PreviewWorld } from './criterion-preview.js';
import type { Selection } from './artifact-derivatives.js';
import { noStore } from './artifact-edits.js';

/** Cowork 22d (ADR-0233) fixture helpers: the personal workbench routes and parsed responses. */
export const wbPath = (project: string, tail = '') =>
  `/v1/projects/${project}/artifact-workbench${tail}`;

export interface TabSpec {
  tabId?: string;
  pane?: 'primary' | 'secondary';
  pinned?: boolean;
  taskId: string;
  selection: Selection;
  selectedRevision?: number;
}

export const tab = (t: TabSpec) => ({
  tabId: t.tabId ?? randomUUID(),
  pane: t.pane ?? 'primary',
  pinned: t.pinned ?? true,
  taskId: t.taskId,
  selection: t.selection,
  selectedRevision: t.selectedRevision ?? 0,
});

export async function getWb(w: PreviewWorld, who: ApiClient, project: string) {
  const res = await who.get(wbPath(project), w.h).expect(200);
  noStore(res);
  const wb = ArtifactWorkbench.parse(res.body);
  expect(res.headers.etag).toBe(`"${wb.revision}"`);
  return wb;
}

export function putWb(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  revision: number,
  body: {
    split?: 'single' | 'split';
    active?: { primary: string | null; secondary: string | null };
    tabs: ReturnType<typeof tab>[];
    discardDrafts?: string[];
  },
) {
  const active = body.active ?? {
    primary: body.tabs.find((t) => t.pane === 'primary')?.tabId ?? null,
    secondary: body.tabs.find((t) => t.pane === 'secondary')?.tabId ?? null,
  };
  return who.put(
    wbPath(project),
    {
      split: body.split ?? 'single',
      active,
      tabs: body.tabs,
      ...(body.discardDrafts ? { discardDrafts: body.discardDrafts } : {}),
    },
    { ...w.h, 'If-Match': `"${revision}"` },
  );
}

export async function putWbOk(...args: Parameters<typeof putWb>) {
  const res = await putWb(...args).expect(200);
  return ArtifactWorkbench.parse(res.body);
}

export async function draftOk(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  tabId: string,
  baseRevision: number,
  content: string,
) {
  const res = await who
    .put(wbPath(project, `/tabs/${tabId}/draft`), { baseRevision, content }, w.h)
    .expect(200);
  noStore(res);
  return ArtifactWorkbenchDraft.parse(res.body);
}

export async function snapshotOk(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  tabId: string,
  revision: number,
  name: string,
) {
  const res = await who
    .post(wbPath(project, '/snapshots'), { tabId, revision, name }, w.h)
    .expect(201);
  return ArtifactWorkbenchSnapshot.parse(res.body);
}

export async function readSnapshot(w: PreviewWorld, who: ApiClient, project: string, id: string) {
  const res = await who.get(wbPath(project, `/snapshots/${id}`), w.h).expect(200);
  noStore(res);
  return ArtifactWorkbenchSnapshotContent.parse(res.body);
}

export async function compareSnapshot(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  id: string,
) {
  const res = await who.get(wbPath(project, `/snapshots/${id}/compare`), w.h).expect(200);
  const c = ArtifactWorkbenchSnapshotComparison.parse(res.body);
  expect(res.headers.etag).toBe(`"${c.head.revision}"`);
  return c;
}

export function restore(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  id: string,
  head: number,
  snapshotSha256: string,
  key: string = randomUUID(),
) {
  return who.post(
    wbPath(project, `/snapshots/${id}/restore`),
    { snapshotSha256 },
    { ...w.h, 'If-Match': `"${head}"`, 'Idempotency-Key': key },
  );
}

export const receipt = (body: unknown) => ArtifactWorkbenchRestoreReceipt.parse(body);
