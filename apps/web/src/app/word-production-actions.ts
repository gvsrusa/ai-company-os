'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { WordProduction, WordProductionPreview, WordProductionRequest } from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 23c (ADR-0238 addendum): "Word document" / "Word form" beside a criterion. Preview
 * resolves the sections and fields the person reviews; Produce sends the same request with the
 * preview's digest and an Idempotency-Key minted at preview. The API reauthorizes the task,
 * criterion, inputs and employee on both.
 */
export type WordState =
  | { status: 'idle' }
  | { status: 'preview'; preview: z.infer<typeof WordProductionPreview>; key: string }
  | { status: 'done'; state: z.infer<typeof WordProduction>['state'] }
  | { status: 'error'; message: string; fields: Record<string, string> };

const Id = z.uuid();
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};
const cells = (l: string) => l.split('|').map((c) => c.trim());
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * Sections: `id | Heading | level | source heading` (the last two optional).
 * Fields: `id | Label | type | section id | required | options, comma separated`.
 */
function read(fd: FormData) {
  const kind = text(fd, 'kind');
  const sections = lines(text(fd, 'sections')).map((l) => {
    const [id = '', heading = '', level = '', from = ''] = cells(l);
    return {
      id,
      heading,
      level: Number(level || '1'),
      paragraphs: [],
      fromSource: from || null,
      table: null,
    };
  });
  const fields =
    kind === 'form'
      ? lines(text(fd, 'fields')).map((l) => {
          const [id = '', label = '', type = 'text', sectionId = '', req = '', opts = ''] =
            cells(l);
          return {
            id,
            label,
            type: type.toLowerCase(),
            required: /^(required|yes|true)$/i.test(req),
            default: null,
            options: opts
              ? opts
                  .split(',')
                  .map((o) => o.trim())
                  .filter(Boolean)
              : null,
            maxLength: null,
            sectionId,
          };
        })
      : [];
  return WordProductionRequest.safeParse({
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
    word: { kind, title: text(fd, 'title'), sections, fields },
  });
}

const FIELD = new Set(['agentId', 'title', 'sections', 'fields']);

export async function wordProductionAction(_prev: WordState, fd: FormData): Promise<WordState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  if (!Id.safeParse(tenantId).success || !Id.safeParse(taskId).success)
    return { status: 'error', message: 'This task is not valid. Reload the page.', fields: {} };
  const parsed = read(fd);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const i of parsed.error.issues) {
      const k = i.path.map(String).find((p) => FIELD.has(p)) ?? 'sections';
      fields[k] ??= i.message;
    }
    return { status: 'error', message: 'Check the highlighted fields.', fields };
  }
  const path = `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`;
  const refused = (status: number, detail: string | undefined, fallback: string) => ({
    status: 'error' as const,
    fields: {},
    message:
      status === 403
        ? 'Only members who can change this task can produce a Word document.'
        : status === 412
          ? 'Something you reviewed changed since the preview. Preview again before producing.'
          : (detail ?? fallback),
  });
  if (fd.get('step') === 'confirm') {
    const r = await api(WordProduction, path, {
      method: 'POST',
      tenantId,
      canWriteCookies: true,
      idempotencyKey: text(fd, 'key'),
      body: { ...parsed.data, previewSha256: text(fd, 'previewSha256') },
    });
    if (r.ok) return { status: 'done', state: r.data.state };
    return refused(r.status, r.problem.detail, 'The document could not be produced.');
  }
  const r = await api(WordProductionPreview, `${path}/preview`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: parsed.data,
  });
  if (r.ok) return { status: 'preview', preview: r.data, key: randomUUID() };
  return refused(r.status, r.problem.detail, 'The document could not be previewed.');
}

export async function retryWordAction(_prev: WordState, fd: FormData): Promise<WordState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This job is not valid. Reload the page.', fields: {} };
  const r = await api(
    WordProduction,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/attempts`,
    { method: 'POST', tenantId, canWriteCookies: true, body: {} },
  );
  if (r.ok) return { status: 'done', state: r.data.state };
  return {
    status: 'error',
    fields: {},
    message:
      r.status === 403
        ? 'Only members who can change this task can run another attempt.'
        : (r.problem.detail ?? 'The attempt could not be started.'),
  };
}
