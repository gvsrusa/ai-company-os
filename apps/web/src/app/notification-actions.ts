'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  PushSubscription,
  PushSubscriptionCreate,
  PushSubscriptionPause,
  PushSubscriptionUpdate,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { PAUSE_LENGTHS } from '@/components/push-labels';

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

/**
 * ADR-0141: names one of the signed-in person's browsers in this organization (empty clears the
 * name). The API checks it is their own subscription in this tenant.
 */
export async function renamePushDeviceAction(
  tenantId: string,
  subscriptionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const t = TenantId.safeParse(tenantId);
  const id = z.uuid().safeParse(subscriptionId);
  if (!t.success || !id.success) return { error: 'Reload the page and try again.' };
  const raw = text(fd, 'label').trim();
  const values = { label: raw };
  const body = PushSubscriptionUpdate.safeParse({ label: raw === '' ? null : raw });
  if (!body.success)
    return {
      fieldErrors: { label: 'Use up to 60 characters, without line breaks.' },
      values,
    };
  const r = await api(PushSubscription, `/v1/me/push-subscriptions/${id.data}`, {
    method: 'PATCH',
    body: body.data,
    tenantId: t.data,
    canWriteCookies: true,
  });
  if (!r.ok)
    return r.status === 404
      ? { error: 'This browser is no longer subscribed here. Reload the page to see your list.' }
      : fromProblem(r.problem, values);
  revalidatePath(`/t/${t.data}`);
  return { done: r.data.label ? `Renamed to “${r.data.label}”.` : 'Name cleared.' };
}

/**
 * ADR-0141: revokes any one of the signed-in person's browsers in this organization, the current
 * one or a lost one. Already gone (revoked elsewhere, or the push service reported it gone) is
 * the same outcome: it receives nothing more from here.
 */
export async function revokePushDeviceAction(
  tenantId: string,
  subscriptionId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const t = TenantId.safeParse(tenantId);
  const id = z.uuid().safeParse(subscriptionId);
  if (!t.success || !id.success) return { error: 'Reload the page and try again.' };
  const r = await api(z.null(), `/v1/me/push-subscriptions/${id.data}`, {
    method: 'DELETE',
    tenantId: t.data,
    canWriteCookies: true,
  });
  if (!r.ok && r.status !== 404) return fromProblem(r.problem, {});
  revalidatePath(`/t/${t.data}`);
  return {
    done: r.ok
      ? 'Revoked. That browser gets no more notifications from this organization.'
      : 'That browser was already removed; it gets no notifications from this organization.',
  };
}

/**
 * ADR-0193: pauses one of the signed-in person's browsers in this organization until the chosen
 * time; the kinds it notifies about stay as they are. The API checks it is their own browser.
 */
export async function pausePushDeviceAction(
  tenantId: string,
  subscriptionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const t = TenantId.safeParse(tenantId);
  const id = z.uuid().safeParse(subscriptionId);
  if (!t.success || !id.success) return { error: 'Reload the page and try again.' };
  const length = PAUSE_LENGTHS.find((l) => l.value === text(fd, 'for'));
  if (!length) return { fieldErrors: { for: 'Choose how long to pause.' } };
  const body = PushSubscriptionPause.parse({
    until: new Date(Date.now() + length.minutes * 60_000).toISOString(),
  });
  const r = await api(PushSubscription, `/v1/me/push-subscriptions/${id.data}/pause`, {
    method: 'PUT',
    body,
    tenantId: t.data,
    canWriteCookies: true,
  });
  if (!r.ok)
    return r.status === 404
      ? { error: 'This browser is no longer subscribed here. Reload the page to see your list.' }
      : fromProblem(r.problem, {});
  revalidatePath(`/t/${t.data}`);
  return {
    done: `Paused for ${length.label}. Work that comes up meanwhile stays in My Work and is not sent to this browser later.`,
  };
}

/** ADR-0193: resumes one of the signed-in person's paused browsers now. */
export async function resumePushDeviceAction(
  tenantId: string,
  subscriptionId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const t = TenantId.safeParse(tenantId);
  const id = z.uuid().safeParse(subscriptionId);
  if (!t.success || !id.success) return { error: 'Reload the page and try again.' };
  const r = await api(PushSubscription, `/v1/me/push-subscriptions/${id.data}/pause`, {
    method: 'DELETE',
    tenantId: t.data,
    canWriteCookies: true,
  });
  if (!r.ok)
    return r.status === 404
      ? { error: 'This browser is no longer subscribed here. Reload the page to see your list.' }
      : fromProblem(r.problem, {});
  revalidatePath(`/t/${t.data}`);
  return { done: 'Resumed. New work notifies this browser again; skipped alerts are not resent.' };
}
