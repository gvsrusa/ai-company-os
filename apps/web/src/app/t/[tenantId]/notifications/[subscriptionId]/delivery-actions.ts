'use server';

import { redirect } from 'next/navigation';
import { PushDeliveryAction } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, type FormState } from '@/server/forms';

/**
 * ADR-0153 "Open current action": resolves, now and for this one delivery, whether it still
 * stands for work the reader can do. Open: go to the queue's own destination for it (the same
 * link My Work uses). Ended: say so; the delivery's recorded outcome is unchanged and nothing is
 * sent. The API returns only same-origin app paths; one outside this organization is not followed.
 */
export async function openDeliveryAction(
  tenantId: string,
  subscriptionId: string,
  deliveryId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(
    PushDeliveryAction,
    `/v1/me/push-subscriptions/${encodeURIComponent(subscriptionId)}/deliveries/${encodeURIComponent(deliveryId)}/action`,
    { tenantId, canWriteCookies: true },
  );
  if (!r.ok)
    return r.status === 404
      ? {
          error:
            'This delivery is no longer recorded: the browser was revoked or removed. Reload the page.',
        }
      : fromProblem(r.problem, {});
  if (r.data.state === 'open' && r.data.path?.startsWith(`/t/${tenantId}/`)) redirect(r.data.path);
  return {
    done: 'The action this notification announced has ended: the work was handled, reassigned or replaced by a later notification. Its delivery record above is unchanged.',
  };
}
