'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CONVERSION_PROFILE_CATALOG,
  ConversionProduction,
  ConversionProductionPreview,
  ConversionProductionRequest,
  ConversionReaderReceiptCreate,
  type ConversionProfileName,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 23e (ADR-0238 addendum): "Convert" beside a criterion. Preview states every loss per
 * element and which requested preservations it breaks; "Convert" sends the same request with the
 * preview's digest and an Idempotency-Key minted at preview, so a resubmitted confirm replays.
 */
export type ConversionState =
  | { status: 'idle' }
  | { status: 'preview'; preview: z.infer<typeof ConversionProductionPreview>; key: string }
  | { status: 'done'; state: z.infer<typeof ConversionProduction>['state'] }
  | { status: 'error'; message: string; fields: Record<string, string> };

const Id = z.uuid();
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};
const on = (fd: FormData, k: string) => fd.get(k) === 'on';

function read(fd: FormData) {
  const profile = text(fd, 'profile') as ConversionProfileName;
  const sourceMime = CONVERSION_PROFILE_CATALOG[profile]?.sourceMime ?? '';
  return ConversionProductionRequest.safeParse({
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
    conversion: {
      profile,
      sourceMime,
      encoding: sourceMime.startsWith('text/markdown') ? 'utf-8' : null,
      title: text(fd, 'title') || null,
      bounds: { maxPages: Number(text(fd, 'maxPages')), maxElements: 500 },
      preserve: {
        textOrder: on(fd, 'textOrder'),
        headings: on(fd, 'headings'),
        links: on(fd, 'links'),
        tables: on(fd, 'tables'),
        images: on(fd, 'images'),
      },
      tolerance: { maxTextLossPermille: Number(text(fd, 'maxTextLossPermille')) },
    },
  });
}

const FIELD = ['agentId', 'profile', 'title', 'maxPages', 'maxTextLossPermille'];

export async function conversionAction(
  _prev: ConversionState,
  fd: FormData,
): Promise<ConversionState> {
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
          .find((p) => FIELD.includes(p)) ?? 'profile';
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
        ? 'Only members who can change this task can convert its evidence.'
        : status === 412
          ? 'Something you reviewed changed since the preview. Preview again before converting.'
          : (detail ?? fallback),
  });
  if (fd.get('step') === 'confirm') {
    const r = await api(ConversionProduction, path, {
      method: 'POST',
      tenantId,
      canWriteCookies: true,
      idempotencyKey: text(fd, 'key'),
      body: { ...parsed.data, previewSha256: text(fd, 'previewSha256') },
    });
    if (r.ok) return { status: 'done', state: r.data.state };
    return refused(r.status, r.problem.detail, 'The conversion could not run.');
  }
  const r = await api(ConversionProductionPreview, `${path}/preview`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: parsed.data,
  });
  if (r.ok) return { status: 'preview', preview: r.data, key: randomUUID() };
  return refused(r.status, r.problem.detail, 'The conversion could not be previewed.');
}

export type ConversionReceiptState =
  | { status: 'idle' }
  | { status: 'done'; outcome: 'passed' | 'failed'; mismatches: string[] }
  | { status: 'error'; message: string };

/** Record what an independent reader showed for the delivered PDF or Markdown file. */
export async function conversionReceiptAction(
  _prev: ConversionReceiptState,
  fd: FormData,
): Promise<ConversionReceiptState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This conversion is not valid. Reload the page.' };
  const head = {
    outputSha256: text(fd, 'outputSha256'),
    reader: { name: text(fd, 'readerName'), version: text(fd, 'readerVersion') },
  };
  const raw = (fd.get('text') ?? '') as string;
  const body = ConversionReaderReceiptCreate.safeParse(
    text(fd, 'operation') === 'compare_pages'
      ? {
          ...head,
          operation: 'compare_pages',
          observation: { pages: Number(text(fd, 'pages')), text: raw },
        }
      : {
          ...head,
          operation: 'edit_reopen',
          observation: {
            find: text(fd, 'find'),
            replace: text(fd, 'replace'),
            reopenedText: raw,
            headings: text(fd, 'headingsShown')
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean),
          },
        },
  );
  if (!body.success)
    return {
      status: 'error',
      message: 'Name the reader and its version, and paste what it showed.',
    };
  const r = await api(
    ConversionProduction,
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
  const last = r.data.readerReceipts.at(-1);
  return { status: 'done', outcome: last?.outcome ?? 'failed', mismatches: last?.mismatches ?? [] };
}

/** Lease the next attempt of a conversion that is queued or whose worker was lost. */
export async function retryConversionAction(
  _prev: ConversionState,
  fd: FormData,
): Promise<ConversionState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This job is not valid. Reload the page.', fields: {} };
  const r = await api(
    ConversionProduction,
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
