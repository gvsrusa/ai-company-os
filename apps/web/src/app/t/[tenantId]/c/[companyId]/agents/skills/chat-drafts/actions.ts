'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import type { z } from 'zod';
import { SkillChatDraft, SkillChatDraftSubmission } from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { chatDraftsHref, draftProblem, parseTools } from './model';

type Draft = z.infer<typeof SkillChatDraft>;
type File = Draft['files'][number];

const NO_ANSWER =
  'No answer came back, so the change may already be saved. Reload the page to see what is true before trying again.';

const draftPath = (companyId: string, draftId: string) =>
  `/v1/companies/${encodeURIComponent(companyId)}/skill-drafts/${encodeURIComponent(draftId)}`;

async function call<T extends z.ZodType>(
  schema: T,
  path: string,
  opts: Parameters<typeof api>[2],
  values: Record<string, string>,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; state: FormState }> {
  let r: ApiResult<z.infer<T>>;
  try {
    r = await api(schema, path, { ...opts, canWriteCookies: true });
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, state: { error: NO_ANSWER, values } };
  }
  if (r.ok) return { ok: true, data: r.data };
  const state = fromProblem(r.problem, values);
  // Recoverable input (the edited text) stays in `values` on every refusal.
  return {
    ok: false,
    state: { ...state, values, error: draftProblem(r.problem.code, state.error ?? '') },
  };
}

/** Sends the draft's whole file set, changed by `change`, against the revision the page showed. */
async function editFiles(
  tenantId: string,
  companyId: string,
  draftId: string,
  revision: number,
  values: Record<string, string>,
  change: (files: File[]) => File[] | string,
): Promise<FormState> {
  const cur = await call(SkillChatDraft, draftPath(companyId, draftId), { tenantId }, values);
  if (!cur.ok) return cur.state;
  const files = change(cur.data.files);
  if (typeof files === 'string') return { error: files, values };
  const r = await call(
    SkillChatDraft,
    draftPath(companyId, draftId),
    { method: 'PATCH', body: { revision, files }, tenantId },
    values,
  );
  revalidatePath(chatDraftsHref(tenantId, companyId), 'layout');
  return r.ok ? { done: 'Saved privately. Nobody else can see this draft.' } : r.state;
}

/** Saves the text of one file. */
export async function saveFileAction(
  tenantId: string,
  companyId: string,
  draftId: string,
  revision: number,
  path: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { content: text(fd, 'content') };
  return editFiles(tenantId, companyId, draftId, revision, values, (files) =>
    files.some((f) => f.path === path)
      ? files.map((f) => (f.path === path ? { ...f, content: values.content } : f))
      : `${path} is no longer in this draft. Reload to see its files.`,
  );
}

/** Adds a data file. */
export async function addFileAction(
  tenantId: string,
  companyId: string,
  draftId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { path: text(fd, 'path').trim(), content: text(fd, 'content') };
  if (!values.path) return { fieldErrors: { path: 'Name the file.' }, values };
  return editFiles(tenantId, companyId, draftId, revision, values, (files) => [
    ...files,
    { path: values.path, kind: 'data', content: values.content },
  ]);
}

/** Removes a data file (the instructions file stays). */
export async function removeFileAction(
  tenantId: string,
  companyId: string,
  draftId: string,
  revision: number,
  path: string,
): Promise<FormState> {
  return editFiles(tenantId, companyId, draftId, revision, {}, (files) =>
    files.filter((f) => f.path !== path),
  );
}

/** Edits the name, description, version and required tools. */
export async function detailsAction(
  tenantId: string,
  companyId: string,
  draftId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    version: text(fd, 'version'),
    requiredTools: text(fd, 'requiredTools'),
  };
  const r = await call(
    SkillChatDraft,
    draftPath(companyId, draftId),
    {
      method: 'PATCH',
      body: {
        revision,
        name: values.name.trim(),
        description: values.description.trim(),
        version: values.version.trim(),
        requiredTools: parseTools(values.requiredTools),
      },
      tenantId,
    },
    values,
  );
  revalidatePath(chatDraftsHref(tenantId, companyId), 'layout');
  return r.ok ? { done: 'Saved privately.' } : r.state;
}

/**
 * Submits exactly the reviewed package (revision and candidate digest) for company review. The
 * version is created unapproved; approval is a separate owner/admin action.
 */
export async function submitAction(
  tenantId: string,
  companyId: string,
  draftId: string,
  reviewed: { revision: number; candidateDigest: string },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await call(
    SkillChatDraftSubmission,
    `${draftPath(companyId, draftId)}/submit`,
    {
      method: 'POST',
      body: reviewed,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    {},
  );
  revalidatePath(chatDraftsHref(tenantId, companyId), 'layout');
  if (!r.ok) return r.state;
  return {
    done: `Submitted ${r.data.version.name} ${r.data.version.version} for review. It is not approved or assigned yet.`,
  };
}
