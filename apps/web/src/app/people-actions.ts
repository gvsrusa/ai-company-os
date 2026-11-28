'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { InvitationCreated, InvitationRedeemed } from '@aicos/contracts';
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
