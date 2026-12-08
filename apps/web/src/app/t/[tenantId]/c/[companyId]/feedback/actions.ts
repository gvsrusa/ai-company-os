'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  FEEDBACK_SCREENSHOT_MAX,
  FeedbackOverview,
  FeedbackPreview,
  FeedbackReport,
  FeedbackReportCreate,
  FeedbackReportEdit,
  ScreenshotType,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';
import { parseDiagnostics } from './model';

/**
 * Cowork 27 (ADR-0239) server actions. Every one goes through the authenticated BFF; the API
 * redacts, rechecks the person, company, revision and destination, and sends nothing unless the
 * submission names the exact reviewed payload and destination revision.
 */
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/feedback`;
const report = (id: string) => `/v1/feedback/reports/${encodeURIComponent(id)}`;

export async function createReportAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    module: text(fd, 'module'),
    description: text(fd, 'description'),
    contact: text(fd, 'contact'),
  };
  const body = FeedbackReportCreate.safeParse({
    module: values.module,
    description: values.description,
    contact: values.contact.trim() ? values.contact : null,
    diagnostics: parseDiagnostics(fd.getAll('diagnostics').filter((v) => typeof v === 'string')),
  });
  if (!body.success)
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: Object.fromEntries(
        body.error.issues.map((i) => [String(i.path[0] ?? ''), i.message]),
      ),
      values,
    };
  const r = await api(
    FeedbackReport,
    `/v1/companies/${encodeURIComponent(companyId)}/feedback/reports`,
    {
      method: 'POST',
      body: body.data,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath(page(tenantId, companyId));
  redirect(`${page(tenantId, companyId)}?report=${r.data.id}`);
}

export async function editReportAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    module: text(fd, 'module'),
    description: text(fd, 'description'),
    contact: text(fd, 'contact'),
  };
  const body = FeedbackReportEdit.safeParse({
    expectedRevision: revision,
    module: values.module,
    description: values.description,
    contact: values.contact.trim() ? values.contact : null,
    diagnostics: parseDiagnostics(fd.getAll('diagnostics').filter((v) => typeof v === 'string')),
  });
  if (!body.success)
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: Object.fromEntries(
        body.error.issues.map((i) => [String(i.path[0] ?? ''), i.message]),
      ),
      values,
    };
  const r = await api(FeedbackReport, report(reportId), {
    method: 'PATCH',
    body: body.data,
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE, values } : fromProblem(r.problem, values);
  return { done: `Saved as revision ${r.data.revision}. Review it again before sending.` };
}

export async function attachScreenshotAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const file = fd.get('screenshot');
  if (!(file instanceof File) || file.size === 0)
    return { error: 'Choose or paste an image first.', fieldErrors: { screenshot: 'Required' } };
  const type = ScreenshotType.safeParse(file.type);
  if (!type.success)
    return {
      error: 'Use a PNG, JPEG or WebP image.',
      fieldErrors: { screenshot: 'PNG, JPEG or WebP only' },
    };
  if (file.size > FEEDBACK_SCREENSHOT_MAX)
    return {
      error: `The image is larger than ${FEEDBACK_SCREENSHOT_MAX / 1024} KiB. Crop it or save it smaller.`,
      fieldErrors: { screenshot: 'Too large' },
    };
  const bytes = Buffer.from(await file.arrayBuffer());
  const r = await api(FeedbackReport, `${report(reportId)}/screenshot`, {
    method: 'PUT',
    body: {
      expectedRevision: revision,
      contentType: type.data,
      dataBase64: bytes.toString('base64'),
    },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  return { done: 'Screenshot attached. It is shown exactly as it will be sent.' };
}

export async function removeScreenshotAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  revision: number,
): Promise<FormState> {
  const r = await api(FeedbackReport, report(reportId), {
    method: 'PATCH',
    body: { expectedRevision: revision, screenshot: null },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  return { done: 'Screenshot removed and deleted.' };
}

export async function previewAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  revision: number,
): Promise<FormState> {
  const r = await api(FeedbackPreview, `${report(reportId)}/preview`, {
    method: 'POST',
    body: { expectedRevision: revision },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  if (r.data.blockedBy === 'support_destination_missing')
    return {
      error:
        'This company has no support destination, so nothing can be sent yet. Your report is kept as a draft.',
    };
  if (r.data.blockedBy === 'support_destination_unavailable')
    return {
      error:
        'Delivery to this support destination is not available on this deployment. Your report is kept as a draft.',
    };
  return { done: 'Reviewed. Check what will be sent below, then send it.' };
}

export async function submitAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  binding: { revision: number; payloadDigest: string; destinationRevision: number },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(FeedbackReport, `${report(reportId)}/submit`, {
    method: 'POST',
    body: {
      expectedRevision: binding.revision,
      payloadDigest: binding.payloadDigest,
      destinationRevision: binding.destinationRevision,
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  switch (r.data.delivery) {
    case 'delivered':
      return { done: 'Delivered. Support confirmed it; the receipt is below.' };
    case 'unknown':
    case 'pending':
      return {
        done: 'Sent, but delivery is not confirmed yet. Your report is kept; check delivery below.',
      };
    default:
      return {
        error: 'It was not delivered. Your report is kept; see why below.',
        nextKey: randomUUID(),
      };
  }
}

export async function reconcileAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  attemptId: string,
): Promise<FormState> {
  const r = await api(FeedbackReport, `${report(reportId)}/reconcile`, {
    method: 'POST',
    body: { attemptId },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return r.data.delivery === 'delivered'
    ? { done: 'Support confirmed it. The receipt is below.' }
    : { done: 'Checked. The outcome is shown below.' };
}

export async function discardAction(
  tenantId: string,
  companyId: string,
  reportId: string,
  revision: number,
): Promise<FormState> {
  const r = await api(FeedbackReport, `${report(reportId)}/discard`, {
    method: 'POST',
    body: { expectedRevision: revision },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  return { done: 'Discarded. Its text and screenshot were deleted.' };
}

export async function configureDestinationAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    label: text(fd, 'label'),
    intakeUrl: text(fd, 'intakeUrl'),
    tokenRef: text(fd, 'tokenRef'),
    acceptanceKeyRef: text(fd, 'acceptanceKeyRef'),
  };
  const r = await api(
    FeedbackOverview,
    `/v1/companies/${encodeURIComponent(companyId)}/feedback/destination`,
    {
      method: 'PUT',
      body: { ...values, expectedRevision: Number(text(fd, 'expectedRevision')) },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: STALE, values } : fromProblem(r.problem, values);
  return {
    done: r.data.destination?.available
      ? `Saved as revision ${r.data.destination.revision}.`
      : 'Saved. Delivery to it is not available on this deployment until the intake is qualified.',
  };
}
