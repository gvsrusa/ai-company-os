'use server';
import {
  GitChangeConfirm,
  GitChangePreview,
  GitChangeRequest,
  GitIndexAttempt,
} from '@aicos/contracts';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';
import { plainMessage } from '@/components/messages';

const enc = encodeURIComponent;

async function inspect(tenantId: string, projectId: string, rootHandle: string) {
  return api(
    GitIndexAttempt,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}/git-inspections`,
    { method: 'POST', tenantId, body: {}, canWriteCookies: true },
  );
}

/** Cowork 10c: inspect the Git worktrees of one granted folder (nothing is changed). */
export async function inspectGitAction(
  tenantId: string,
  companyId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const rootHandle = String(fd.get('rootHandle') ?? '');
  if (!rootHandle) return { error: 'Choose a folder to inspect.' };
  const r = await inspect(tenantId, projectId, rootHandle);
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(
    `/t/${tenantId}/c/${companyId}/worker-pools/folders/explore/${projectId}?git=${r.data.id}#git-h`,
  );
}

/** Inspect again after a stale review, keeping the worktree, action and selected paths. */
export async function reinspectGitAction(
  tenantId: string,
  companyId: string,
  projectId: string,
  rootHandle: string,
  keep: { worktree: string; action: string; paths: string[] },
): Promise<{ error: string }> {
  const r = await inspect(tenantId, projectId, rootHandle);
  if (!r.ok) return { error: plainMessage(r.problem.detail ?? r.problem.title) };
  const q = new URLSearchParams({
    git: r.data.id,
    wt: keep.worktree,
    act: keep.action,
    sel: keep.paths.join('\n'),
  });
  redirect(`/t/${tenantId}/c/${companyId}/worker-pools/folders/explore/${projectId}?${q}#git-h`);
}

export type GitReviewed =
  { ok: true; preview: GitChangePreview } | { ok: false; error: string; code?: string };

/** Review a change: the exact before/after and diff of every selected path. */
export async function previewGitAction(
  tenantId: string,
  inspectionId: string,
  input: unknown,
): Promise<GitReviewed> {
  const body = GitChangeRequest.safeParse(input);
  if (!body.success) return { ok: false, error: 'Select at least one changed path.' };
  const r = await api(
    GitChangePreview,
    `/v1/git-index-attempts/${enc(inspectionId)}/mutation-preview`,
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

export type GitConfirmed =
  { ok: true; change: GitIndexAttempt } | { ok: false; error: string; code?: string };

/** Confirm the reviewed change: the folder's installation applies it under the index lock. */
export async function confirmGitAction(
  tenantId: string,
  inspectionId: string,
  idempotencyKey: string,
  input: unknown,
): Promise<GitConfirmed> {
  const body = GitChangeConfirm.safeParse(input);
  if (!body.success) return { ok: false, error: 'Type each untracked file name to remove it.' };
  const r = await api(GitIndexAttempt, `/v1/git-index-attempts/${enc(inspectionId)}/mutations`, {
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
  return { ok: true, change: r.data };
}
