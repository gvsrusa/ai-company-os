'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ArtifactProduction,
  ArtifactProductionPreview,
  ArtifactProductionRequest,
} from '@aicos/contracts';
import { api } from '@/server/api';

/**
 * Cowork 23a (ADR-0238): "Produce spreadsheet" beside a criterion. Preview resolves every value
 * the person reviews; Produce sends the same request with the preview's digest and an
 * Idempotency-Key minted at preview, so a resubmitted confirm replays instead of running twice.
 * The API reauthorizes the task, criterion, input and employee on both.
 */
export type ProductionState =
  | { status: 'idle' }
  | {
      status: 'preview';
      preview: z.infer<typeof ArtifactProductionPreview>;
      key: string;
    }
  | { status: 'done'; state: z.infer<typeof ArtifactProduction>['state'] }
  | { status: 'error'; message: string; fields: Record<string, string> };

const Id = z.uuid();
const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v.trim() : '';
};

/** The request from the form; field errors name the form field. */
function read(fd: FormData) {
  const columns = text(fd, 'columns')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const at = l.lastIndexOf(':');
      return at < 0
        ? { header: l, type: 'text' }
        : {
            header: l.slice(0, at).trim(),
            type: l
              .slice(at + 1)
              .trim()
              .toLowerCase(),
          };
    });
  const chartKind = text(fd, 'chartKind');
  const rows = text(fd, 'expectedRows');
  const total = text(fd, 'expectedTotal');
  return ArtifactProductionRequest.safeParse({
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
    spreadsheet: {
      sheetName: text(fd, 'sheetName'),
      columns,
      dedupe: fd.get('dedupe') === 'on',
      groupBy: text(fd, 'groupBy'),
      measure: text(fd, 'measure'),
      decimals: Number(text(fd, 'decimals') || '2'),
      chart:
        chartKind && chartKind !== 'none'
          ? { kind: chartKind, title: text(fd, 'chartTitle') || 'Totals' }
          : null,
      csv: fd.get('csv') === 'on',
      expectedRows: rows ? Number(rows) : null,
      expectedTotal: total || null,
    },
  });
}

const FIELD: Record<string, string> = {
  agentId: 'agentId',
  sheetName: 'sheetName',
  columns: 'columns',
  groupBy: 'groupBy',
  measure: 'measure',
  decimals: 'decimals',
  expectedRows: 'expectedRows',
  expectedTotal: 'expectedTotal',
};

export async function productionAction(
  _prev: ProductionState,
  fd: FormData,
): Promise<ProductionState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  if (!Id.safeParse(tenantId).success || !Id.safeParse(taskId).success)
    return { status: 'error', message: 'This task is not valid. Reload the page.', fields: {} };
  const parsed = read(fd);
  if (!parsed.success) {
    const fields: Record<string, string> = {};
    for (const i of parsed.error.issues) {
      const k = i.path.map(String).find((p) => FIELD[p]) ?? 'columns';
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
        ? 'Only members who can change this task can produce a workbook.'
        : status === 412
          ? 'Something you reviewed changed since the preview. Preview again before producing.'
          : (detail ?? fallback),
  });
  if (fd.get('step') === 'confirm') {
    const key = text(fd, 'key');
    const previewSha256 = text(fd, 'previewSha256');
    const r = await api(ArtifactProduction, path, {
      method: 'POST',
      tenantId,
      canWriteCookies: true,
      idempotencyKey: key,
      body: { ...parsed.data, previewSha256 },
    });
    if (r.ok) return { status: 'done', state: r.data.state };
    return refused(r.status, r.problem.detail, 'The workbook could not be produced.');
  }
  const r = await api(ArtifactProductionPreview, `${path}/preview`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
    body: parsed.data,
  });
  if (r.ok) return { status: 'preview', preview: r.data, key: randomUUID() };
  return refused(r.status, r.problem.detail, 'The workbook could not be previewed.');
}

export async function retryProductionAction(
  _prev: ProductionState,
  fd: FormData,
): Promise<ProductionState> {
  const tenantId = text(fd, 'tenantId');
  const taskId = text(fd, 'taskId');
  const jobId = text(fd, 'jobId');
  if (![tenantId, taskId, jobId].every((v) => Id.safeParse(v).success))
    return { status: 'error', message: 'This job is not valid. Reload the page.', fields: {} };
  const r = await api(
    ArtifactProduction,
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
