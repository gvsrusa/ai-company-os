'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  CoworkNotificationPreferences,
  CoworkNotificationPreferencesUpdate,
  DeviceTestResult,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem } from '@/server/forms';

export type PreferenceSaveResult =
  | { ok: true; preferences: z.infer<typeof CoworkNotificationPreferences> }
  | { ok: false; conflict: boolean; message: string };
export type DeviceTestActionResult =
  { ok: true; result: z.infer<typeof DeviceTestResult> } | { ok: false; message: string };

const Ids = z.object({ tenantId: z.uuid(), subscriptionId: z.uuid() });
const path = (s: string) => `/v1/me/push-subscriptions/${encodeURIComponent(s)}`;
const plain = (p: Parameters<typeof fromProblem>[0]) =>
  fromProblem(p, {}).error ?? 'Something went wrong and nothing was changed. Try again.';

/**
 * ADR-0247: saves this browser's four Cowork choices at the revision the person saw. A 412 means
 * another tab or device changed them first: nothing is saved and the page shows the current
 * choices. The API checks the browser is the caller's own in this organization.
 */
export async function saveCoworkPreferencesAction(
  tenantId: string,
  subscriptionId: string,
  input: unknown,
): Promise<PreferenceSaveResult> {
  const ids = Ids.safeParse({ tenantId, subscriptionId });
  const body = CoworkNotificationPreferencesUpdate.safeParse(input);
  if (!ids.success || !body.success)
    return { ok: false, conflict: false, message: 'Reload the page and try again.' };
  const r = await api(
    CoworkNotificationPreferences,
    `${path(ids.data.subscriptionId)}/cowork-preferences`,
    { method: 'PUT', body: body.data, tenantId: ids.data.tenantId, canWriteCookies: true },
  );
  if (!r.ok) {
    if (r.status === 404)
      return {
        ok: false,
        conflict: false,
        message:
          'This browser is no longer registered: it was revoked or removed. Reload the page.',
      };
    const conflict = r.status === 412;
    revalidatePath(`/t/${ids.data.tenantId}/notifications/${ids.data.subscriptionId}`);
    return {
      ok: false,
      conflict,
      message: conflict
        ? 'These choices were changed in another tab or on another device, so nothing was saved. The current choices are shown now; review them and save again.'
        : plain(r.problem),
    };
  }
  revalidatePath(`/t/${ids.data.tenantId}/notifications/${ids.data.subscriptionId}`);
  return { ok: true, preferences: r.data };
}

/** ADR-0247: one generic test notification to this browser now (one per minute). */
export async function testDeviceAction(
  tenantId: string,
  subscriptionId: string,
): Promise<DeviceTestActionResult> {
  const ids = Ids.safeParse({ tenantId, subscriptionId });
  if (!ids.success) return { ok: false, message: 'Reload the page and try again.' };
  const r = await api(
    DeviceTestResult,
    `${path(ids.data.subscriptionId)}/cowork-preferences/test`,
    { method: 'POST', body: {}, tenantId: ids.data.tenantId, canWriteCookies: true },
  );
  if (!r.ok)
    return {
      ok: false,
      message:
        r.status === 429
          ? 'A test was sent to this browser less than a minute ago. Wait a minute, then try again.'
          : r.status === 404
            ? 'This browser is no longer registered: it was revoked or removed. Reload the page.'
            : plain(r.problem),
    };
  revalidatePath(`/t/${ids.data.tenantId}/notifications/${ids.data.subscriptionId}`);
  return { ok: true, result: r.data };
}
