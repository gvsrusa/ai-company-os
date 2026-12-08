'use server';

import { revalidatePath } from 'next/cache';
import {
  CHANNEL_CREDENTIAL_ROLES,
  ChannelAdapterChallengeCreated,
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
  ChannelBindingDisconnected,
  ChannelPairingApproved,
  ChannelPairingRejected,
  ChannelProviderApproval,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';
import { PROVIDER_LABEL, testText } from './model';

/**
 * Cowork 21 server actions. Every one goes through the authenticated BFF; the API rechecks role,
 * membership, the account version and the provider.
 */
const page = (tenantId: string, companyId: string, provider: string) =>
  `/t/${tenantId}/c/${companyId}/integrations/channels/adapters/${provider}`;
const base = (companyId: string, provider: string) =>
  `/v1/companies/${encodeURIComponent(companyId)}/channels/${provider}`;

export async function saveAccountAction(
  tenantId: string,
  companyId: string,
  provider: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  const roles: readonly string[] = CHANNEL_CREDENTIAL_ROLES[p];
  const values = Object.fromEntries(roles.map((r) => [r, text(fd, r)]));
  const r = await api(ChannelAdapterOverview, base(companyId, p), {
    method: 'PUT',
    body: { credentials: values, expectedVersion: Number(text(fd, 'expectedVersion')) },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) {
    if (r.status === 412) return { error: STALE, values };
    return fromProblem(r.problem, values);
  }
  return { done: 'Saved. Run the credential check to verify the account.' };
}

export async function credentialCheckAction(
  tenantId: string,
  companyId: string,
  provider: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  const r = await api(ChannelAdapterTest, `${base(companyId, p)}/tests`, {
    method: 'POST',
    body: { operation: 'credential_check' },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) return fromProblem(r.problem, {});
  const t = r.data;
  return t.outcome === 'passed' ? { done: testText(t) } : { error: testText(t) };
}

/** Slice 21 follow-up: a one-use pairing code for the caller on this provider account. */
export async function startPairingAction(
  tenantId: string,
  companyId: string,
  provider: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  const commands = fd.getAll('commands').filter((x): x is string => typeof x === 'string');
  const values = { projectId: text(fd, 'projectId'), commands: commands.join('\n') };
  const r = await api(ChannelAdapterChallengeCreated, `${base(companyId, p)}/challenges`, {
    method: 'POST',
    body: { projectId: values.projectId, commands },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) return fromProblem(r.problem, values);
  return {
    done: `Code created. Send it to the ${PROVIDER_LABEL[p]} app in a direct message within 10 minutes.`,
    once: {
      label: 'Send this in a direct message to the app',
      value: r.data.pairText,
      help: 'The code works once and only for you. Nothing is connected until you approve the conversation that used it on this page.',
    },
  };
}

/** Approve exactly the reviewed tuple the page showed (the API refuses any difference). */
export async function approvePairingAction(
  tenantId: string,
  companyId: string,
  provider: string,
  challengeId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  let reviewed: unknown;
  try {
    reviewed = JSON.parse(text(fd, 'approval'));
  } catch {
    reviewed = null;
  }
  const body = ChannelProviderApproval.safeParse(reviewed);
  if (!body.success)
    return { error: 'This review is out of date. Reload the page and review it again.' };
  const r = await api(
    ChannelPairingApproved,
    `/v1/channel-pairings/${encodeURIComponent(challengeId)}/approve`,
    { method: 'POST', body: body.data, tenantId, canWriteCookies: true },
  );
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Approved. The conversation is connected to you and this project.' };
}

export async function rejectPairingAction(
  tenantId: string,
  companyId: string,
  provider: string,
  challengeId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  const r = await api(
    ChannelPairingRejected,
    `/v1/channel-pairings/${encodeURIComponent(challengeId)}/reject`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Rejected. The code no longer works and nothing was connected.' };
}

export async function disconnectBindingAction(
  tenantId: string,
  companyId: string,
  provider: string,
  bindingId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const p = ChannelAdapterProvider.parse(provider);
  const r = await api(
    ChannelBindingDisconnected,
    `/v1/channel-bindings/${encodeURIComponent(bindingId)}/disconnect`,
    {
      method: 'POST',
      body: { expectedRevision: Number(text(fd, 'expectedRevision')) },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId, p));
  if (!r.ok) {
    if (r.status === 412) return { error: STALE };
    return fromProblem(r.problem, {});
  }
  const { fenced, inFlight } = r.data;
  return {
    done: `Disconnected. ${fenced} queued message${fenced === 1 ? '' : 's'} stopped${inFlight ? `; ${inFlight} already handed to the provider` : ''}.`,
  };
}
