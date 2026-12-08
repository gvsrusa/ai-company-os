'use server';
import {
  FolderReadResult,
  TaskFolderPin,
  type FolderReadRequest,
  type TaskFolderPinCreate,
} from '@aicos/contracts';
import { revalidatePath } from 'next/cache';
import { api } from '@/server/api';
import { plainMessage } from '@/components/messages';

const enc = encodeURIComponent;
type Out<T> = { ok: true; data: T } | { ok: false; code: string; error: string };

function out<T>(
  r:
    | { ok: true; data: T }
    | { ok: false; problem: { code: string; detail?: string; title: string } },
): Out<T> {
  return r.ok
    ? { ok: true, data: r.data }
    : { ok: false, code: r.problem.code, error: plainMessage(r.problem.detail ?? r.problem.title) };
}

/** ADR-0219: ask the folder's installation for one listing, one preview or a pinned revision. */
export async function requestFolderReadAction(
  tenantId: string,
  projectId: string,
  rootHandle: string,
  body: FolderReadRequest,
) {
  return out(
    await api(
      FolderReadResult,
      `/v1/projects/${enc(projectId)}/folder-grants/${enc(rootHandle)}/reads`,
      { method: 'POST', tenantId, body, canWriteCookies: true },
    ),
  );
}

export async function loadFolderReadAction(tenantId: string, readId: string) {
  return out(
    await api(FolderReadResult, `/v1/folder-reads/${enc(readId)}`, {
      tenantId,
      canWriteCookies: true,
    }),
  );
}

/** Pin the reviewed revision; the key makes a repeated click the same pin. */
export async function pinFolderSourceAction(
  tenantId: string,
  taskId: string,
  idempotencyKey: string,
  body: TaskFolderPinCreate,
) {
  const r = out(
    await api(TaskFolderPin, `/v1/tasks/${enc(taskId)}/folder-pins`, {
      method: 'POST',
      tenantId,
      body,
      idempotencyKey,
      canWriteCookies: true,
    }),
  );
  if (r.ok) revalidatePath(`/t/${tenantId}/task/${taskId}`);
  return r;
}
