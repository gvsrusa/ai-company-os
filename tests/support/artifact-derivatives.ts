import { expect } from 'vitest';
import { ArtifactDerivative, ArtifactDerivativePage } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import type { PreviewWorld } from './criterion-preview.js';

/**
 * Cowork 22b (ADR-0233) fixture helpers over the 22a preview world: the criterion-bound
 * derivative URLs and their parsed responses.
 */
export type Selection = {
  position: number;
  criterion: string;
  taskVersion?: number;
  transitionId?: string;
  evidenceId?: string;
  sha256?: string;
};

export function derivativePath(task: string, q: Selection, page?: number, image = false) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) s.set(k, String(v));
  const tail = page === undefined ? '' : `/pages/${page}${image ? '/image' : ''}`;
  return `/v1/tasks/${task}/artifact-derivatives${tail}?${s}`;
}

const noStore = (res: { headers: Record<string, string> }) => {
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
};

export async function status(w: PreviewWorld, who: ApiClient, task: string, q: Selection) {
  const res = await who.get(derivativePath(task, q), w.h).expect(200);
  noStore(res);
  return ArtifactDerivative.parse(res.body);
}

export async function render(w: PreviewWorld, who: ApiClient, task: string, q: Selection) {
  const res = await who.post(derivativePath(task, q), undefined, w.h).expect(200);
  noStore(res);
  return ArtifactDerivative.parse(res.body);
}

export async function readPage(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  page: number,
) {
  const res = await who.get(derivativePath(task, q, page), w.h).expect(200);
  noStore(res);
  return ArtifactDerivativePage.parse(res.body);
}

export async function readImage(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  q: Selection,
  page: number,
) {
  const res = await who
    .get(derivativePath(task, q, page, true), w.h)
    .buffer(true)
    .parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    })
    .expect(200);
  noStore(res);
  expect(res.headers['content-type']).toBe('image/png');
  return res.body as Buffer;
}
