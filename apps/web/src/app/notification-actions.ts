'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { PushSubscription, PushSubscriptionCreate } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem } from '@/server/forms';

const message = (p: Parameters<typeof fromProblem>[0]) =>
  fromProblem(p, {}).error ?? 'Something went wrong and nothing was changed. Try again.';

export type PushActionResult = { ok: true } | { ok: false; message: string };

const TenantId = z.uuid();

/**
 * Opts this browser in for push in one organization (ADR-0058). The browser's subscription is
 * re-validated here and again by the API; the tenant comes from the page the person is on and
 * the API verifies their membership.
 */
export async function subscribePushAction(
  tenantId: string,
  input: unknown,
): Promise<PushActionResult> {
  const t = TenantId.safeParse(tenantId);
  const body = PushSubscriptionCreate.safeParse(input);
  if (!t.success || !body.success)
    return { ok: false, message: 'This browser returned a subscription we cannot use.' };
  const r = await api(PushSubscription, '/v1/me/push-subscriptions', {
    method: 'POST',
    body: body.data,
    tenantId: t.data,
    canWriteCookies: true,
  });
  if (!r.ok) return { ok: false, message: message(r.problem) };
  revalidatePath(`/t/${t.data}`);
  return { ok: true };
}

/** Turns push off for this browser in this organization only (other organizations keep theirs). */
export async function unsubscribePushAction(
  tenantId: string,
  subscriptionId: string,
): Promise<PushActionResult> {
  const t = TenantId.safeParse(tenantId);
  const id = z.uuid().safeParse(subscriptionId);
  if (!t.success || !id.success) return { ok: false, message: 'Reload the page and try again.' };
  const r = await api(z.null(), `/v1/me/push-subscriptions/${id.data}`, {
    method: 'DELETE',
    tenantId: t.data,
    canWriteCookies: true,
  });
  // Already gone (another tab, or the push service said the browser unsubscribed): that is off.
  if (!r.ok && r.status !== 404) return { ok: false, message: message(r.problem) };
  revalidatePath(`/t/${t.data}`);
  return { ok: true };
}
