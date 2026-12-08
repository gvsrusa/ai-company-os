import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  CoworkSessionCreated,
  HtmlExcerptPreview,
  WorkbenchViewerDerivative,
  WorkbenchViewerPage,
  type WorkbenchViewerProfile,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { PreviewWorld } from './criterion-preview.js';
import type { Selection } from './artifact-derivatives.js';

/** Cowork 22e fixture helpers: viewer-profile derivative URLs and HTML excerpt requests. */
const qs = (q: Selection) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) s.set(k, String(v));
  return s.toString();
};

export function viewerPath(task: string, profile: string, q: Selection, page?: number) {
  const tail = page === undefined ? '' : `/pages/${page}`;
  return `/v1/tasks/${task}/artifact-derivatives/profiles/${profile}${tail}?${qs(q)}`;
}

const noStore = (res: { headers: Record<string, string> }) => {
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
};

export async function viewerRender(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  profile: WorkbenchViewerProfile,
  q: Selection,
) {
  const res = await who.post(viewerPath(task, profile, q), undefined, w.h);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  noStore(res);
  return WorkbenchViewerDerivative.parse(res.body);
}

export async function viewerStatus(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  profile: WorkbenchViewerProfile,
  q: Selection,
) {
  const res = await who.get(viewerPath(task, profile, q), w.h).expect(200);
  noStore(res);
  return WorkbenchViewerDerivative.parse(res.body);
}

export async function viewerPage(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  profile: WorkbenchViewerProfile,
  q: Selection,
  page: number,
  sha256: string,
) {
  const res = await who.get(viewerPath(task, profile, { ...q, sha256 }, page), w.h);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  noStore(res);
  return WorkbenchViewerPage.parse(res.body);
}

/** A conversation in `project` owned by `who`. */
export async function conversation(
  w: PreviewWorld,
  who: ApiClient,
  project: string,
  title: string,
) {
  return CoworkSessionCreated.parse(
    (
      await who
        .post(
          `/v1/projects/${project}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          w.h,
        )
        .expect(201)
    ).body,
  ).session.id;
}

export const excerptPreviewPath = (task: string, q: Selection) =>
  `/v1/tasks/${task}/html-excerpts/preview?${qs(q)}`;

export async function excerptPreview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  range: { start: number; end: number },
  sessionId: string,
) {
  const res = await who.post(
    excerptPreviewPath(task, q),
    { range, destination: { kind: 'session', sessionId } },
    w.h,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return HtmlExcerptPreview.parse(res.body);
}

/** The attach body confirming exactly `preview`. */
export function attachBody(task: string, q: Selection, preview: HtmlExcerptPreview) {
  const selection = Object.fromEntries(Object.entries(q).filter(([k]) => k !== 'sha256'));
  return {
    clientRequestId: randomUUID(),
    taskId: task,
    selection,
    range: preview.range,
    recipientRevision: preview.destination.recipientRevision,
    expiresAt: preview.expiresAt,
    disclosureDigest: preview.disclosureDigest,
  };
}
