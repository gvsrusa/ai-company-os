'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ImageProduction,
  ImageProductionPreview,
  ImageProductionRequest,
  ImageReaderReceiptCreate,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 23b (ADR-0238 addendum): "Process images" beside a criterion. Preview resolves every
 * value the person reviews (inputs, outputs, losses, destination, maximum charge, checks);
 * "Produce images" sends the same request with the preview's digest and an Idempotency-Key minted
 * at preview, so a resubmitted confirm replays instead of running twice.
 */
export type ImageProductionState =
  | { status: 'idle' }
  | { status: 'preview'; preview: z.infer<typeof ImageProductionPreview>; key: string }
  | { status: 'done'; state: z.infer<typeof ImageProduction>['state'] }
  | { status: 'error'; message: string; fields: Record<string, string> };

const Id = z.uuid();
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};
const int = (fd: FormData, k: string) => {
  const v = text(fd, k);
  return v === '' ? null : Number(v);
};

/** The request from the form; field errors name the form field. */
function read(fd: FormData) {
  const crop = ['cropX', 'cropY', 'cropWidth', 'cropHeight'].map((k) => int(fd, k));
  const resize = ['resizeWidth', 'resizeHeight'].map((k) => int(fd, k));
  const expected = ['expectedWidth', 'expectedHeight'].map((k) => int(fd, k));
  const format = text(fd, 'format') === 'jpeg' ? 'jpeg' : 'png';
  return ImageProductionRequest.safeParse({
    criterion: {
      position: Number(text(fd, 'position')),
      criterion: text(fd, 'criterion'),
      taskVersion: Number(text(fd, 'taskVersion')),
    },
    inputs: fd
      .getAll('evidenceIds')
      .filter((v): v is string => typeof v === 'string')
      .map((evidenceId) => ({ evidenceId })),
    agentId: text(fd, 'agentId'),
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    image: {
      operation: 'process',
      instruction: null,
      masks: [],
      process: {
        crop: crop.some((v) => v !== null)
          ? { x: crop[0] ?? 0, y: crop[1] ?? 0, width: crop[2], height: crop[3] }
          : null,
        resize: resize.some((v) => v !== null)
          ? { width: resize[0], height: resize[1], fit: text(fd, 'fit') || 'inside' }
          : null,
      },
      output: { format, quality: format === 'jpeg' ? (int(fd, 'quality') ?? 90) : null },
      generate: null,
      model: null,
      consent: [],
      spend: null,
      expected: expected.some((v) => v !== null)
        ? { width: expected[0], height: expected[1] }
        : null,
    },
  });
}

const FIELD: Record<string, string> = {
  agentId: 'agentId',
  inputs: 'evidenceIds',
  crop: 'crop',
  resize: 'resize',
  quality: 'quality',
  expected: 'expected',
};

export async function imageProductionAction(
  _prev: ImageProductionState,
  fd: FormData,
): Promise<ImageProductionState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  if (!Id.safeParse(tenantId).success || !Id.safeParse(taskId).success)
    return { status: 'error', message: 'This task is not valid. Reload the page.', fields: {} };
  const parsed = read(fd);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const i of parsed.error.issues) {
      const k =
        [...i.path]
          .reverse()
          .map(String)
          .find((p) => FIELD[p]) ?? 'resize';
      fields[FIELD[k] ?? k] ??= i.message;
    }
    return { status: 'error', message: 'Check the highlighted fields.', fields };
  }
  const path = `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions`;
  const refused = (status: number, detail: string | undefined, fallback: string) => ({
    status: 'error' as const,
    fields: {},
    message:
      status === 403
        ? 'Only members who can change this task can produce images.'
        : status === 412
          ? 'Something you reviewed changed since the preview. Preview again before producing.'
          : (detail ?? fallback),
  });
  if (fd.get('step') === 'confirm') {
    const r = await api(ImageProduction, path, {
      method: 'POST',
      tenantId,
      canWriteCookies: true,
      idempotencyKey: text(fd, 'key'),
      body: { ...parsed.data, previewSha256: text(fd, 'previewSha256') },
    });
    if (r.ok) return { status: 'done', state: r.data.state };
    return refused(r.status, r.problem.detail, 'The images could not be produced.');
  }
  const r = await api(ImageProductionPreview, `${path}/preview`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: parsed.data,
  });
  if (r.ok) return { status: 'preview', preview: r.data, key: randomUUID() };
  return refused(r.status, r.problem.detail, 'The images could not be previewed.');
}

export type ImageReceiptState =
  | { status: 'idle' }
  | { status: 'done'; outcome: 'passed' | 'failed'; mismatches: string[] }
  | { status: 'error'; message: string };

/** Record what an independent image reader showed for one delivered image. */
export async function imageReceiptAction(
  _prev: ImageReceiptState,
  fd: FormData,
): Promise<ImageReceiptState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This image is not valid. Reload the page.' };
  const body = ImageReaderReceiptCreate.safeParse({
    outputId: text(fd, 'outputId'),
    outputSha256: text(fd, 'outputSha256'),
    reader: { name: text(fd, 'readerName'), version: text(fd, 'readerVersion') },
    operation: 'open_render',
    observed: {
      format: text(fd, 'observedFormat'),
      width: int(fd, 'observedWidth'),
      height: int(fd, 'observedHeight'),
    },
    losses: text(fd, 'losses')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  });
  if (!body.success)
    return {
      status: 'error',
      message: 'Name the reader and its version, and the format, width and height it showed.',
    };
  const r = await api(
    ImageProduction,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/reader-receipts`,
    { method: 'POST', tenantId, canWriteCookies: true, body: body.data },
  );
  if (!r.ok)
    return {
      status: 'error',
      message:
        r.status === 403
          ? 'Only reviewers of this task can record a reader receipt.'
          : (r.problem.detail ?? 'The receipt could not be recorded.'),
    };
  const item = r.data.items.find((i) => i.output?.id === body.data.outputId);
  const last = item?.readerReceipts.at(-1);
  return {
    status: 'done',
    outcome: last?.outcome ?? 'failed',
    mismatches: last?.mismatches ?? [],
  };
}

/** Lease the next attempt of an image job that is queued or whose worker was lost. */
export async function retryImageProductionAction(
  _prev: ImageProductionState,
  fd: FormData,
): Promise<ImageProductionState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This job is not valid. Reload the page.', fields: {} };
  const r = await api(
    ImageProduction,
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/attempts`,
    { method: 'POST', tenantId, canWriteCookies: true, body: {} },
  );
  if (r.ok) return { status: 'done', state: r.data.state };
  return {
    status: 'error',
    fields: {},
    message: r.problem.detail ?? 'The attempt could not be started.',
  };
}
