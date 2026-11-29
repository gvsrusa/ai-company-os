'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { Invitation, InvitationCreated, InvitationRedeemed, Member } from '@aicos/contracts';
import { api } from '@/server/api';
import { when } from '@/components/chrome';
import { webEnv } from '@/server/env';
import { fromProblem, text, type FormState } from '@/server/forms';

export async function inviteAction(
  tenantId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    role: text(fd, 'role'),
    note: text(fd, 'note'),
    expiresInHours: Number.parseInt(text(fd, 'expiresInHours') || '72', 10),
  };
  const r = await api(
    InvitationCreated,
    `/v1/tenants/${encodeURIComponent(tenantId)}/invitations`,
    { method: 'POST', body, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}`);
  const link = new URL(
    `/join?code=${encodeURIComponent(r.data.code)}`,
    webEnv().APP_BASE_URL,
  ).toString();
  // The link is shown once and never again, so it is a one-time value: the dialog stays open
  // with the link in a field until the person has copied it.
  return {
    done: 'Invitation link created.',
    once: {
      label: 'Invitation link',
      value: link,
      help: `Share it with the person you are inviting. It works once, expires ${when(r.data.expiresAt)} and will not be shown again.`,
    },
  };
}

/**
 * ADR-0150: withdraws an outstanding invitation so its link stops working. The API rechecks at
 * revoke time; when it was used, revoked or expired meanwhile (409), or is not this
 * organization's (404), nothing changes and the list reopens with the current state.
 */
export async function revokeInvitationAction(
  tenantId: string,
  invitationId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    Invitation,
    `/v1/tenants/${encodeURIComponent(tenantId)}/invitations/${encodeURIComponent(invitationId)}/revoke`,
    { method: 'POST', body: {}, canWriteCookies: true },
  );
  if (!r.ok && r.status !== 409 && r.status !== 404) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/people/invitations`);
  redirect(`/t/${tenantId}/people/invitations?${r.ok ? 'revoked=1' : 'stale=1'}#invitations-h`);
}

export async function joinAction(_p: FormState, fd: FormData): Promise<FormState> {
  const r = await api(InvitationRedeemed, '/v1/invitations/redeem', {
    method: 'POST',
    body: { code: text(fd, 'code').trim() },
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { code: text(fd, 'code') });
  revalidatePath('/');
  redirect(`/t/${r.data.tenantId}?joined`);
}

/**
 * Suspends a teammate (ADR-0096): owners only, against the member version the page showed. On
 * success the People list opens; a stale version says so and the page reloads with the current
 * state.
 */
export async function suspendMemberAction(
  tenantId: string,
  userId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  const r = await api(
    Member,
    `/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(userId)}/suspension`,
    { method: 'POST', body: values, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) {
    if (r.status === 412) revalidatePath(`/t/${tenantId}/people/${userId}/suspend`);
    return fromProblem(r.problem, values);
  }
  revalidatePath(`/t/${tenantId}`);
  redirect(`/t/${tenantId}?suspended=${encodeURIComponent(userId)}#people-h`);
}

/**
 * Reinstates a suspended teammate (ADR-0101): owners only, against the member version the page
 * showed. `role` is the retained role the page showed; for an owner or admin the confirmation
 * checkbox sends it as `confirmRole`, and the API refuses the reinstatement without it. On success
 * the People list opens; a stale version reloads the page with the current state.
 */
export async function reinstateMemberAction(
  tenantId: string,
  userId: string,
  version: number,
  role: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  const elevated = role === 'owner' || role === 'admin';
  const body = {
    ...values,
    ...(elevated && text(fd, 'confirmRole') === 'true' ? { confirmRole: role } : {}),
  };
  const r = await api(
    Member,
    `/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(userId)}/reinstatement`,
    { method: 'POST', body, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) {
    if (r.status === 412) revalidatePath(`/t/${tenantId}/people/${userId}/reinstate`);
    return fromProblem(r.problem, values);
  }
  revalidatePath(`/t/${tenantId}`);
  redirect(`/t/${tenantId}?reinstated=${encodeURIComponent(userId)}#people-h`);
}
