'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AnyArtifactProduction,
  DeckProductionPreview,
  DeckProductionRequest,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { parseOutline } from './outline';

/**
 * Cowork 23d (ADR-0238 addendum): "Produce deck" beside a criterion. Preview resolves the slide
 * outline, inputs, employee, checks and each feature's availability; Produce sends the same
 * request with the preview digest under an Idempotency-Key minted at preview. The API
 * reauthorizes everything on both.
 */
export type DeckState =
  | { status: 'idle' }
  | { status: 'preview'; preview: z.infer<typeof DeckProductionPreview>; key: string }
  | { status: 'done'; state: string }
  | { status: 'error'; message: string; fields: Record<string, string> };

const Id = z.uuid();
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

function read(fd: FormData) {
  const outline = parseOutline(text(fd, 'outline'), { source: fd.get('source') === 'on' });
  if (!outline.ok) return { error: { outline: outline.message } };
  const parsed = DeckProductionRequest.safeParse({
    criterion: {
      position: Number(text(fd, 'position')),
      criterion: text(fd, 'criterion'),
      taskVersion: Number(text(fd, 'taskVersion')),
    },
    inputs: [{ evidenceId: text(fd, 'evidenceId') }],
    agentId: text(fd, 'agentId'),
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    deck: { profile: text(fd, 'profile'), title: text(fd, 'title'), slides: outline.slides },
  });
  if (parsed.success) return { data: parsed.data };
  const fields: Record<string, string> = {};
  for (const i of parsed.error.issues) {
    const p = i.path.map(String);
    const k = p.includes('agentId')
      ? 'agentId'
      : p.includes('title') && p.length === 2
        ? 'title'
        : p.includes('profile')
          ? 'profile'
          : 'outline';
    // Name the slide so the person can find the line in the outline.
    const slide = p[1] === 'slides' && p[2] !== undefined ? `Slide ${Number(p[2]) + 1}: ` : '';
    fields[k] ??= `${slide}${i.message}`;
  }
  return { error: fields };
}

const refused = (status: number, detail: string | undefined, fallback: string): DeckState => ({
  status: 'error',
  fields: {},
  message:
    status === 403
      ? 'Only members who can change this task can produce a deck.'
      : status === 412
        ? 'Something you reviewed changed since the preview. Preview again before producing.'
        : (detail ?? fallback),
});

export async function deckAction(_prev: DeckState, fd: FormData): Promise<DeckState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  if (!Id.safeParse(tenantId).success || !Id.safeParse(taskId).success)
    return { status: 'error', message: 'This task is not valid. Reload the page.', fields: {} };
  const r = read(fd);
  if (!r.data)
    return { status: 'error', message: 'Check the highlighted fields.', fields: r.error };
  const path = `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`;
  if (fd.get('step') === 'confirm') {
    const res = await api(AnyArtifactProduction, path, {
      method: 'POST',
      tenantId,
      canWriteCookies: true,
      idempotencyKey: text(fd, 'key'),
      body: { ...r.data, previewSha256: text(fd, 'previewSha256') },
    });
    if (res.ok) return { status: 'done', state: res.data.state };
    return refused(res.status, res.problem.detail, 'The deck could not be produced.');
  }
  const res = await api(DeckProductionPreview, `${path}/preview`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: r.data,
  });
  if (res.ok) return { status: 'preview', preview: res.data, key: randomUUID() };
  return refused(res.status, res.problem.detail, 'The deck could not be previewed.');
}

export async function retryDeckAction(_prev: DeckState, fd: FormData): Promise<DeckState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This job is not valid. Reload the page.', fields: {} };
  const res = await api(
    AnyArtifactProduction,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/attempts`,
    { method: 'POST', tenantId, canWriteCookies: true, body: {} },
  );
  if (res.ok) return { status: 'done', state: res.data.state };
  return {
    status: 'error',
    fields: {},
    message: res.problem.detail ?? 'The attempt could not be started.',
  };
}
