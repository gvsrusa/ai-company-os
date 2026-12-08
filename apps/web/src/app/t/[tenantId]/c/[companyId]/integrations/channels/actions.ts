'use server';

import { revalidatePath } from 'next/cache';
import {
  ChannelBinding,
  ChannelBindingDisconnected,
  ChannelChallengeCreated,
  ChannelDeliveryPass,
  ChannelHandoff,
  TelegramChannelSetup,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { webEnv } from '@/server/env';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';
import { qrCells } from './qr';

/**
 * Cowork 20 (ADR-0232) server actions for the Channels page. Every one goes through the
 * authenticated BFF; the API rechecks role, membership, project and the binding's revision.
 */
const page = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/integrations/channels`;
const base = (companyId: string) =>
  `/v1/companies/${encodeURIComponent(companyId)}/channels/telegram`;

export async function configureBotAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { tokenRef: text(fd, 'tokenRef'), webhookSecretRef: text(fd, 'webhookSecretRef') };
  const r = await api(TelegramChannelSetup, base(companyId), {
    method: 'PUT',
    body: { ...values, expectedVersion: Number(text(fd, 'expectedVersion')) },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) {
    if (r.status === 412) return { error: STALE, values };
    return fromProblem(r.problem, values);
  }
  return {
    done:
      r.data.bot?.status === 'verified'
        ? `Saved and verified as @${r.data.bot.username}.`
        : 'Saved, but not verified: see the bot status for why.',
  };
}

export async function startChallengeAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const commands = fd.getAll('commands').filter((x): x is string => typeof x === 'string');
  const values = { projectId: text(fd, 'projectId'), commands: commands.join('\n') };
  const r = await api(ChannelChallengeCreated, `${base(companyId)}/challenges`, {
    method: 'POST',
    body: { projectId: values.projectId, commands },
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, values);
  return {
    done: 'Code created. Send it to the bot from your Telegram account within 10 minutes.',
    once: {
      label: 'Send this to the bot',
      value: r.data.startCommand,
      help: `Or open ${r.data.deepLink} on the device with Telegram. The code works once and only for you; this page will ask you to confirm the chat that used it.`,
    },
  };
}

export async function confirmChallengeAction(
  tenantId: string,
  companyId: string,
  challengeId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ChannelBinding,
    `/v1/channel-challenges/${encodeURIComponent(challengeId)}/confirm`,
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
  return { done: 'Chat connected. Telegram confirms the connection in the chat.' };
}

export async function disconnectAction(
  tenantId: string,
  companyId: string,
  bindingId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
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
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) {
    if (r.status === 412) return { error: STALE };
    return fromProblem(r.problem, {});
  }
  const { fenced, inFlight, remainWithProvider } = r.data;
  return {
    done: `Disconnected. ${fenced} queued message(s) were not sent${inFlight ? `, ${inFlight} already sent to Telegram keep their recorded outcome` : ''}; ${remainWithProvider} delivered message(s) stay in the Telegram chat.`,
  };
}

export async function retryDeliveriesAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(ChannelDeliveryPass, `${base(companyId)}/deliveries/retry`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  const p = r.data;
  const held =
    p.heldBecause === 'rate_limited'
      ? ' Telegram asked to slow down; the rest wait.'
      : p.heldBecause === 'adapter_not_qualified'
        ? ' The adapter is not yet qualified here, so nothing was sent.'
        : p.heldBecause === 'credential_unavailable'
          ? ' The bot token could not be read, so nothing was sent.'
          : '';
  return {
    done: `${p.delivered} delivered, ${p.rejected} rejected, ${p.unknown} unknown, ${p.fenced} stopped.${held}`,
  };
}

export type HandoffState =
  | { state: 'idle' }
  | { state: 'ready'; url: string; expiresAt: string; cells: boolean[][] }
  | { state: 'error'; message: string };

/** A new sign-in handoff for this page (replacing the previous one) and its QR modules. */
export async function handoffAction(
  tenantId: string,
  companyId: string,
  _p: HandoffState,
  _fd: FormData,
): Promise<HandoffState> {
  const r = await api(
    ChannelHandoff,
    `/v1/companies/${encodeURIComponent(companyId)}/channels/handoffs`,
    {
      method: 'POST',
      body: { returnPath: page(tenantId, companyId) },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return { state: 'error', message: r.problem.detail };
  const url = new URL(r.data.path, webEnv().APP_BASE_URL).toString();
  return { state: 'ready', url, expiresAt: r.data.expiresAt, cells: qrCells(url) };
}
