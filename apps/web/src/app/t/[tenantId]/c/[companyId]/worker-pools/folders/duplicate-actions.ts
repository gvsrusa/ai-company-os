'use server';
import {
  FileDuplicateCleanup,
  FileDuplicateCleanupConfirm,
  FileDuplicateCleanupPreview,
  FileDuplicateCleanupRequest,
  FileDuplicateScan,
} from '@aicos/contracts';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';
import { plainMessage } from '@/components/messages';

const enc = encodeURIComponent;

/** Cowork 10b: scan the selected folders for identical files (nothing is changed). */
export async function scanDuplicatesAction(
  tenantId: string,
  companyId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const rootHandles = fd.getAll('rootHandles').map(String);
  if (rootHandles.length === 0) return { error: 'Choose at least one folder to scan.' };
  const r = await api(FileDuplicateScan, `/v1/projects/${enc(projectId)}/file-duplicate-scans`, {
    method: 'POST',
    tenantId,
    body: { rootHandles },
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(
    `/t/${tenantId}/c/${companyId}/worker-pools/folders/explore/${projectId}?scan=${r.data.id}#duplicates-h`,
  );
}

export type Reviewed =
  { ok: true; preview: FileDuplicateCleanupPreview } | { ok: false; error: string; code?: string };

/** Review a cleanup: which copies would be removed, per folder, against which survivor. */
export async function previewCleanupAction(
  tenantId: string,
  scanId: string,
  input: unknown,
): Promise<Reviewed> {
  const body = FileDuplicateCleanupRequest.safeParse(input);
  if (!body.success)
    return { ok: false, error: 'Choose the copy to keep and at least one copy to remove.' };
  const r = await api(
    FileDuplicateCleanupPreview,
    `/v1/file-duplicate-scans/${enc(scanId)}/cleanup-preview`,
    { method: 'POST', tenantId, body: body.data, canWriteCookies: true },
  );
  if (!r.ok)
    return {
      ok: false,
      error: plainMessage(r.problem.detail ?? r.problem.title),
      code: r.problem.code,
    };
  return { ok: true, preview: r.data };
}

export type Confirmed =
  { ok: true; cleanup: FileDuplicateCleanup } | { ok: false; error: string; code?: string };

/** Confirm the reviewed cleanup: one guarded delete batch is staged per folder. */
export async function confirmCleanupAction(
  tenantId: string,
  scanId: string,
  idempotencyKey: string,
  input: unknown,
): Promise<Confirmed> {
  const body = FileDuplicateCleanupConfirm.safeParse(input);
  if (!body.success) return { ok: false, error: 'Type each file name to confirm its removal.' };
  const r = await api(FileDuplicateCleanup, `/v1/file-duplicate-scans/${enc(scanId)}/cleanups`, {
    method: 'POST',
    tenantId,
    body: body.data,
    idempotencyKey,
    canWriteCookies: true,
  });
  if (!r.ok)
    return {
      ok: false,
      error: plainMessage(r.problem.detail ?? r.problem.title),
      code: r.problem.code,
    };
  return { ok: true, cleanup: r.data };
}
