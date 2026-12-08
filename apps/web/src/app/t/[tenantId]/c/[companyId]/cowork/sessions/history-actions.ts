'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  SessionGroup,
  SessionGroupCreated,
  SessionLifecycleRequest,
  SessionLifecycleResult,
  SessionPins,
  SessionReadPosition,
  SessionSharing,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { movePin, togglePin } from './history-model';

/**
 * Cowork 14b (ADR-0228 addendum): personal organization (pins, read position, groups) and the
 * shared lifecycle of sessions (rename, participants, reviewed archive/restore/delete).
 */

const Nothing = z.null();
const base = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/cowork/sessions`;
const ids = (fd: FormData, key: string) =>
  text(fd, key)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const PIN_STALE =
  'Your pinned sessions changed in another tab. Nothing changed; the list now shows them as they are.';

/** Pins, unpins or moves one session in the caller's pinned order, checked against `expected`. */
export async function pinAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  change: 'pin' | 'unpin' | 'up' | 'down',
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const expected = ids(fd, 'expected');
  const pinned =
    change === 'pin' || change === 'unpin'
      ? togglePin(expected, sessionId, change === 'pin')
      : movePin(expected, sessionId, change === 'up' ? -1 : 1);
  const r = await api(
    SessionPins,
    `/v1/companies/${encodeURIComponent(companyId)}/cowork-session-pins`,
    { method: 'PUT', tenantId, body: { expected, pinned }, canWriteCookies: true },
  );
  revalidatePath(base(tenantId, companyId));
  if (!r.ok) return r.status === 412 ? { error: PIN_STALE } : fromProblem(r.problem, {});
  return { done: change === 'unpin' ? 'Unpinned.' : 'Pinned.' };
}

/** Sets the caller's own read position (mark read, or mark unread from a message on). */
export async function readPositionAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  readSequence: number,
  _prev: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    SessionReadPosition,
    `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/read-position`,
    { method: 'PUT', tenantId, body: { readSequence }, canWriteCookies: true },
  );
  revalidatePath(base(tenantId, companyId), 'layout');
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: r.data.unread === 0 ? 'Marked read.' : 'Marked unread.' };
}

export async function createGroupAction(
  tenantId: string,
  companyId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { name: text(fd, 'name') };
  const sessionIds = fd.getAll('sessionIds').filter((v): v is string => typeof v === 'string');
  const key = text(fd, 'idempotencyKey');
  const r = await api(
    SessionGroupCreated,
    `/v1/companies/${encodeURIComponent(companyId)}/cowork-session-groups`,
    {
      method: 'POST',
      tenantId,
      body: { name: values.name.trim(), clientGroupId: key, sessionIds },
      canWriteCookies: true,
    },
  ).catch(() => null);
  if (!r)
    return {
      nextKey: key,
      values,
      error: 'No answer came back, so the group may exist. Create it again: at most one is made.',
    };
  if (!r.ok) return { ...fromProblem(r.problem, values), nextKey: randomUUID() };
  revalidatePath(base(tenantId, companyId));
  return { done: `Group “${r.data.group.name}” saved.`, nextKey: randomUUID() };
}

export async function updateGroupAction(
  tenantId: string,
  companyId: string,
  groupId: string,
  revision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { name: text(fd, 'name') };
  const sessionIds = fd.getAll('sessionIds').filter((v): v is string => typeof v === 'string');
  const r = await api(SessionGroup, `/v1/cowork-session-groups/${encodeURIComponent(groupId)}`, {
    method: 'PATCH',
    tenantId,
    ifMatch: revision,
    body: { name: values.name.trim(), sessionIds },
    canWriteCookies: true,
  });
  revalidatePath(base(tenantId, companyId), 'layout');
  if (!r.ok)
    return r.status === 412
      ? {
          values,
          error: 'This group was changed in another tab. Reload to see it; nothing changed.',
        }
      : fromProblem(r.problem, values);
  return { done: 'Group saved.' };
}

export async function deleteGroupAction(
  tenantId: string,
  companyId: string,
  groupId: string,
  revision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm:
        'Delete this group? Only the group goes; its sessions and everyone’s access stay as they are.',
    };
  const r = await api(Nothing, `/v1/cowork-session-groups/${encodeURIComponent(groupId)}`, {
    method: 'DELETE',
    tenantId,
    ifMatch: revision,
    canWriteCookies: true,
  });
  if (!r.ok && r.status !== 404)
    return r.status === 412
      ? { error: 'This group was changed in another tab. Reload to see it; nothing changed.' }
      : fromProblem(r.problem, {});
  revalidatePath(base(tenantId, companyId));
  redirect(base(tenantId, companyId));
}

const SHARED_STALE =
  'This session’s shared details changed since you opened them. Reload to see them; nothing changed.';

export async function renameAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  metadataRevision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { title: text(fd, 'title') };
  const r = await api(
    SessionSharing,
    `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/sharing`,
    {
      method: 'PATCH',
      tenantId,
      ifMatch: metadataRevision,
      body: { title: values.title.trim() },
      canWriteCookies: true,
    },
  );
  revalidatePath(base(tenantId, companyId), 'layout');
  if (!r.ok)
    return r.status === 412 ? { values, error: SHARED_STALE } : fromProblem(r.problem, values);
  return { done: 'Renamed for everyone in this session.' };
}

export async function participantAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  metadataRevision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const userId = text(fd, 'userId');
  const canManage = fd.get('canManage') === 'on';
  const r = await api(
    SessionSharing,
    `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(userId)}`,
    {
      method: 'PUT',
      tenantId,
      ifMatch: metadataRevision,
      body: { canManage },
      canWriteCookies: true,
    },
  );
  revalidatePath(base(tenantId, companyId), 'layout');
  if (!r.ok) return r.status === 412 ? { error: SHARED_STALE } : fromProblem(r.problem, {});
  return { done: canManage ? 'Added as a manager.' : 'Added as a participant.' };
}

export async function removeParticipantAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  userId: string,
  metadataRevision: number,
  leaving: boolean,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: leaving
        ? 'Leave this session? It disappears for you now, with its messages and search results, until someone adds you again.'
        : 'Remove this person? The session, its messages and its search results disappear for them now.',
    };
  const r = await api(
    Nothing,
    `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/participants/${encodeURIComponent(userId)}`,
    { method: 'DELETE', tenantId, ifMatch: metadataRevision, canWriteCookies: true },
  );
  revalidatePath(base(tenantId, companyId), 'layout');
  if (!r.ok) return r.status === 412 ? { error: SHARED_STALE } : fromProblem(r.problem, {});
  if (leaving) redirect(base(tenantId, companyId));
  return { done: 'Removed.' };
}

/**
 * Applies a reviewed archive, restore or delete. The form carries exactly the reviewed set and
 * revisions; its idempotency key is the client request ID, so a retry after a lost reply returns
 * the original result.
 */
export async function lifecycleAction(
  tenantId: string,
  companyId: string,
  reviewed: Omit<SessionLifecycleRequest, 'clientRequestId'>,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const key = text(fd, 'idempotencyKey');
  const body = SessionLifecycleRequest.parse({ ...reviewed, clientRequestId: key });
  const r = await api(
    SessionLifecycleResult,
    `/v1/companies/${encodeURIComponent(companyId)}/cowork-session-lifecycle`,
    { method: 'POST', tenantId, body, canWriteCookies: true },
  ).catch(() => null);
  if (!r)
    return {
      nextKey: key,
      error: 'No answer came back, so this may already be done. Confirm again: it is applied once.',
    };
  if (!r.ok)
    return r.status === 412
      ? {
          nextKey: randomUUID(),
          error:
            'These sessions or this group changed since you reviewed them. Nothing changed. Reload to review what applies now.',
        }
      : { ...fromProblem(r.problem, {}), nextKey: randomUUID() };
  revalidatePath(base(tenantId, companyId), 'layout');
  const view = reviewed.action === 'archive' ? '?view=archived' : '';
  redirect(`${base(tenantId, companyId)}${view}`);
}
