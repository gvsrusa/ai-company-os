'use server';

import { revalidatePath } from 'next/cache';
import {
  ChannelBinding,
  ChannelPairingRejected,
  ChannelProviderTest,
  ChannelReturnDecided,
  ChannelReturnPass,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';
import { TEST_OPERATION_TEXT, returnLabel, testLabel } from './model';

/**
 * Cowork 20b (ADR-0232 addendum) server actions: provider tests, pairing decisions and file
 * returns. Every one goes through the authenticated BFF; the API rechecks role, binding revision,
 * bot identity and source disclosure.
 */
const page = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/integrations/channels`;
const base = (companyId: string) =>
  `/v1/companies/${encodeURIComponent(companyId)}/channels/telegram`;

export async function runTestAction(
  tenantId: string,
  companyId: string,
  operation: 'credential' | 'text_send' | 'document_send' | 'image_send',
  bindingId: string | null,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(ChannelProviderTest, `${base(companyId)}/tests`, {
    method: 'POST',
    body: operation === 'credential' ? { operation } : { operation, bindingId },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `${TEST_OPERATION_TEXT[operation]}: ${testLabel(r.data).text}.` };
}

export async function approvePairingAction(
  tenantId: string,
  companyId: string,
  challengeId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ChannelBinding,
    `/v1/channel-pairings/${encodeURIComponent(challengeId)}/approve`,
    {
      method: 'POST',
      body: {
        externalUserId: Number(text(fd, 'externalUserId')),
        chatId: Number(text(fd, 'chatId')),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Approved. The chat is connected; Telegram confirms it in the chat.' };
}

export async function rejectPairingAction(
  tenantId: string,
  companyId: string,
  challengeId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    ChannelPairingRejected,
    `/v1/channel-pairings/${encodeURIComponent(challengeId)}/reject`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Rejected. The code no longer works and nothing was connected.' };
}

export async function confirmReturnAction(
  tenantId: string,
  companyId: string,
  requestId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ChannelReturnDecided,
    `/v1/channel-return-requests/${encodeURIComponent(requestId)}/confirm`,
    {
      method: 'POST',
      body: {
        artifactId: text(fd, 'artifactId'),
        sha256: text(fd, 'sha256'),
        bindingRevision: Number(text(fd, 'bindingRevision')),
        expectedVersion: Number(text(fd, 'expectedVersion')),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  revalidatePath(`${page(tenantId, companyId)}/returns/${requestId}`);
  if (!r.ok) {
    if (r.status === 412) return { error: STALE };
    return fromProblem(r.problem, {});
  }
  return { done: `${returnLabel(r.data.request).text}.` };
}

export async function rejectReturnAction(
  tenantId: string,
  companyId: string,
  requestId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ChannelReturnDecided,
    `/v1/channel-return-requests/${encodeURIComponent(requestId)}/reject`,
    {
      method: 'POST',
      body: { expectedVersion: Number(text(fd, 'expectedVersion')) },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  revalidatePath(`${page(tenantId, companyId)}/returns/${requestId}`);
  if (!r.ok) {
    if (r.status === 412) return { error: STALE };
    return fromProblem(r.problem, {});
  }
  return { done: 'Declined. Nothing was sent.' };
}

export async function retryReturnsAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(ChannelReturnPass, `${base(companyId)}/returns/retry`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  const p = r.data;
  return {
    done: `${p.delivered} delivered, ${p.rejected} rejected, ${p.unknown} unknown, ${p.fenced} stopped.${p.heldBecause ? ' The rest wait.' : ''}`,
  };
}
