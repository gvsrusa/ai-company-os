'use server';
import { ProjectFolderGrant } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { api } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';

const enc = encodeURIComponent;
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/worker-pools`;

/**
 * ADR-0219: grant a registered folder to a project for reading. `version` is the grant's version
 * the operator saw (0 when the project never had one), so a concurrent change is refused.
 */
export async function grantFolderAction(
  tenantId: string,
  companyId: string,
  rootHandle: string,
  label: string,
  versions: Record<string, number>,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const projectId = text(fd, 'projectId');
  if (!projectId) return { fieldErrors: { projectId: 'Choose a project.' } };
  const r = await api(
    ProjectFolderGrant,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}`,
    {
      method: 'PUT',
      tenantId,
      body: { access: 'read' },
      ifMatch: versions[projectId] ?? 0,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { projectId });
  return { done: `Granted ${label} to the project for reading.` };
}

export async function revokeFolderGrantAction(
  tenantId: string,
  companyId: string,
  rootHandle: string,
  projectId: string,
  description: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Revoke ${description}? Reads in progress are discarded and the project can no longer list or preview the folder. Revisions already pinned to tasks stay recorded.`,
    };
  const r = await api(
    ProjectFolderGrant,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}`,
    { method: 'DELETE', tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `Revoked ${description}.` };
}
