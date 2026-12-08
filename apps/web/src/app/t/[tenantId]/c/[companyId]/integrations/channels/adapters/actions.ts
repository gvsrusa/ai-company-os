'use server';

import { revalidatePath } from 'next/cache';
import {
  CHANNEL_CREDENTIAL_ROLES,
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';
import { testText } from './model';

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
