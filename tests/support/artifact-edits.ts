import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  ArtifactEditComparison,
  ArtifactEditContent,
  ArtifactEditDocument,
  ArtifactEditHeadChanged,
  ArtifactEditSaved,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { PreviewWorld } from './criterion-preview.js';
import type { Selection } from './artifact-derivatives.js';

/**
 * Cowork 22c (ADR-0233) fixture helpers over the 22a preview world: the criterion-bound edit URLs
 * and their parsed responses.
 */
export function editPath(
  task: string,
  q: Selection,
  tail: '' | '/revisions' | `/revisions/${number}` | '/compare' = '',
  extra: Record<string, string | number> = {},
) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...q, ...extra })) if (v !== undefined) s.set(k, String(v));
  return `/v1/tasks/${task}/artifact-edits${tail}?${s}`;
}

export const noStore = (res: { headers: Record<string, string> }) => {
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
};

export async function open(w: PreviewWorld, who: ApiClient, task: string, q: Selection) {
  const res = await who.get(editPath(task, q), w.h).expect(200);
  noStore(res);
  return ArtifactEditDocument.parse(res.body);
}

export async function readRevision(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  n: number,
) {
  const res = await who.get(editPath(task, q, `/revisions/${n}`), w.h).expect(200);
  noStore(res);
  return ArtifactEditContent.parse(res.body);
}

export async function compare(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  base: number,
  head: number,
) {
  const res = await who.get(editPath(task, q, '/compare', { base, head }), w.h).expect(200);
  noStore(res);
  return ArtifactEditComparison.parse(res.body);
}

/** POST a save; returns the raw response (status checked by the caller). */
export function post(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  body: { content: string; sourceSha256: string; destinationTaskId?: string },
  head: number,
  key: string = randomUUID(),
) {
  return who.post(
    editPath(task, q, '/revisions'),
    { destinationTaskId: task, ...body },
    { ...w.h, 'If-Match': `"${head}"`, 'Idempotency-Key': key },
  );
}

export async function saveOk(...args: Parameters<typeof post>) {
  const res = await post(...args).expect(201);
  noStore(res);
  return ArtifactEditSaved.parse(res.body);
}

export async function saveStale(...args: Parameters<typeof post>) {
  const res = await post(...args).expect(412);
  expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  return ArtifactEditHeadChanged.parse(res.body);
}
