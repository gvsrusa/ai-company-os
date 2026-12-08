'use server';
import { FileBatch, FolderWriteGrant, FolderWriteOptInResult } from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { parseBatchLines } from './batch-lines';

const enc = encodeURIComponent;
const pools = (t: string, c: string) => `/t/${t}/c/${c}/worker-pools`;
const batches = (t: string, c: string) => `${pools(t, c)}/folders/batches`;

/** ADR-0226: an owner or admin declares an installation a dedicated host (or withdraws it). */
export async function folderWriteOptInAction(
  tenantId: string,
  companyId: string,
  installationId: string,
  dedicated: boolean,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!dedicated && !confirmed(fd))
    return {
      confirm:
        'Stop write-back on this installation? Batches already staged on it can no longer be published until it is opted in again. Nothing on the machine changes.',
    };
  const r = await api(
    FolderWriteOptInResult,
    `/v1/companies/${enc(companyId)}/folder-write/installations/${enc(installationId)}`,
    { method: 'PUT', tenantId, body: { dedicated }, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(pools(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: dedicated ? 'Opted in as a dedicated host.' : 'Write-back stopped.' };
}

/** Grant a project `stage` or `publish` on a folder it already reads. */
export async function grantFolderWriteAction(
  tenantId: string,
  companyId: string,
  rootHandle: string,
  installationId: string,
  versions: Record<string, number>,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const projectId = text(fd, 'projectId');
  const capability = text(fd, 'capability');
  if (!projectId) return { fieldErrors: { projectId: 'Choose a project.' } };
  if (capability !== 'stage' && capability !== 'publish')
    return { fieldErrors: { capability: 'Choose stage or publish.' } };
  const r = await api(
    FolderWriteGrant,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}/write/${capability}`,
    {
      method: 'PUT',
      tenantId,
      body: { installationId },
      ifMatch: versions[`${projectId}:${capability}`] ?? 0,
      canWriteCookies: true,
    },
  );
  revalidatePath(pools(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { projectId, capability });
  return { done: `Granted ${capability} to ${r.data.projectName}.` };
}

export async function revokeFolderWriteAction(
  tenantId: string,
  companyId: string,
  rootHandle: string,
  projectId: string,
  capability: string,
  description: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Revoke ${description}? Batches waiting for the installation under it stop before they change anything; receipts already recorded stay.`,
    };
  const r = await api(
    FolderWriteGrant,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}/write/${capability}`,
    { method: 'DELETE', tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(pools(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `Revoked ${description}.` };
}

/** Propose a batch: the installation stages it; nothing on disk changes. */
export async function stageFileBatchAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    folder: text(fd, 'folder'),
    title: text(fd, 'title').trim(),
    lines: text(fd, 'lines'),
  };
  const [projectId, rootHandle] = values.folder.split(':');
  if (!projectId || !rootHandle) return { fieldErrors: { folder: 'Choose a folder.' }, values };
  if (!values.title) return { fieldErrors: { title: 'Name the batch.' }, values };
  const parsed = parseBatchLines(values.lines);
  if ('error' in parsed) return { fieldErrors: { lines: parsed.error }, values };
  const r = await api(
    FileBatch,
    `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}/file-batches`,
    {
      method: 'POST',
      tenantId,
      body: { title: values.title, operations: parsed.operations },
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values);
  redirect(`${batches(tenantId, companyId)}/${r.data.id}`);
}

/** Publish exactly the reviewed selection; every overwrite and delete carries its typed name. */
export async function publishFileBatchAction(
  tenantId: string,
  companyId: string,
  batchId: string,
  manifestDigest: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const operations = fd.getAll('operations').filter((v): v is string => typeof v === 'string');
  if (!operations.length) return { fieldErrors: { operations: 'Select at least one change.' } };
  const confirmations = operations.flatMap((operationId) => {
    const name = text(fd, `confirm-${operationId}`);
    return name ? [{ operationId, name }] : [];
  });
  // A refused publish keeps the selection and the typed names, so the person fixes one thing.
  const values: Record<string, string> = {
    operations: operations.join('\n'),
    ...Object.fromEntries(confirmations.map((c) => [`confirm-${c.operationId}`, c.name])),
  };
  const r = await api(FileBatch, `/v1/file-batches/${enc(batchId)}/publish`, {
    method: 'POST',
    tenantId,
    body: { manifestDigest, operations, confirmations },
    ifMatch: version,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  revalidatePath(`${batches(tenantId, companyId)}/${batchId}`);
  if (!r.ok) return fromProblem(r.problem, values);
  return { done: `Publishing ${operations.length} reviewed change(s). Receipts appear below.` };
}

/** Reconcile or discard: neither writes to the folder. */
export async function fileBatchStepAction(
  tenantId: string,
  companyId: string,
  batchId: string,
  step: 'reconcile' | 'discard',
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (step === 'discard' && !confirmed(fd))
    return {
      confirm:
        'Discard this batch? Nothing more is published from it. Changes already applied stay on disk and their receipts stay recorded.',
    };
  const r = await api(FileBatch, `/v1/file-batches/${enc(batchId)}/${step}`, {
    method: 'POST',
    tenantId,
    body: {},
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(`${batches(tenantId, companyId)}/${batchId}`);
  if (!r.ok) return fromProblem(r.problem, {});
  return {
    done:
      step === 'reconcile'
        ? 'Reconciling: the installation checks every path against its journal.'
        : 'Batch discarded.',
  };
}
