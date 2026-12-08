'use server';
import {
  FolderBatchStaged,
  FolderIntake,
  FolderIntakeCreate,
  FolderIntakePreview,
  FolderIntakeTransfer,
} from '@aicos/contracts';
import { redirect } from 'next/navigation';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { plainMessage } from '@/components/messages';

const enc = encodeURIComponent;
const folders = (t: string, c: string) => `/t/${t}/c/${c}/worker-pools/folders`;

export type Declared =
  | { ok: true; intake: FolderIntake }
  | { ok: false; error: string; items?: { name: string; reason: string | null }[] };

/**
 * ADR-0219 addendum (09b): declare the files the picker hashed. A preview checks names, sizes and
 * collisions first; nothing is declared unless every file can be sent.
 */
export async function declareIntakeAction(
  tenantId: string,
  projectId: string,
  idempotencyKey: string,
  input: unknown,
): Promise<Declared> {
  const body = FolderIntakeCreate.safeParse(input);
  const preview = await api(
    FolderIntakePreview,
    `/v1/projects/${enc(projectId)}/folder-intakes/preview`,
    { method: 'POST', tenantId, body: input, canWriteCookies: true },
  );
  if (!preview.ok)
    return { ok: false, error: plainMessage(preview.problem.detail ?? preview.problem.title) };
  if (!preview.data.acceptable || !body.success)
    return {
      ok: false,
      error: 'Some files cannot be sent. Nothing was sent.',
      items: preview.data.items.filter((i) => i.check !== 'ok'),
    };
  const r = await api(FolderIntake, `/v1/projects/${enc(projectId)}/folder-intakes`, {
    method: 'POST',
    tenantId,
    body: body.data,
    idempotencyKey,
    canWriteCookies: true,
  });
  if (!r.ok) return { ok: false, error: plainMessage(r.problem.detail ?? r.problem.title) };
  return { ok: true, intake: r.data };
}

/** Ask the installation to send a pinned file back to the asker. */
export async function askDownloadAction(
  tenantId: string,
  companyId: string,
  intakeId: string,
  itemId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    FolderIntakeTransfer,
    `/v1/folder-intakes/${enc(intakeId)}/items/${enc(itemId)}/downloads`,
    { method: 'POST', tenantId, body: {}, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(`${folders(tenantId, companyId)}/intakes/${intakeId}?download=${r.data.id}`);
}

/** Stage the pinned files as a reviewed import batch; nothing lands until it is published. */
export async function saveIntakeAction(
  tenantId: string,
  companyId: string,
  intakeId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { title: text(fd, 'title').trim(), destination: text(fd, 'destination').trim() };
  if (!values.title) return { fieldErrors: { title: 'Name the batch.' }, values };
  const r = await api(FolderBatchStaged, `/v1/folder-intakes/${enc(intakeId)}/save`, {
    method: 'POST',
    tenantId,
    body: values,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values);
  redirect(`${folders(tenantId, companyId)}/batches/${r.data.batchId}`);
}

/** Propose copying one file within a root or between two roots of one installation. */
export async function copyFileAction(
  tenantId: string,
  companyId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    title: text(fd, 'title').trim(),
    source: text(fd, 'source'),
    sourcePath: text(fd, 'sourcePath').trim(),
    destination: text(fd, 'destination'),
    destinationPath: text(fd, 'destinationPath').trim(),
  };
  if (!values.title) return { fieldErrors: { title: 'Name the batch.' }, values };
  const r = await api(FolderBatchStaged, `/v1/projects/${enc(projectId)}/folder-transfers`, {
    method: 'POST',
    tenantId,
    body: {
      title: values.title,
      kind: 'copy',
      source: { rootHandle: values.source, path: values.sourcePath },
      destination: { rootHandle: values.destination, path: values.destinationPath },
    },
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) {
    // The API names nested paths (source.path); show them on the matching inputs.
    const s = fromProblem(r.problem, values);
    for (const e of r.problem.errors ?? []) {
      const f = { 'source.path': 'sourcePath', 'destination.path': 'destinationPath' }[e.path];
      if (f) (s.fieldErrors ??= {})[f] = plainMessage(e.message);
    }
    return s;
  }
  redirect(`${folders(tenantId, companyId)}/batches/${r.data.batchId}`);
}
