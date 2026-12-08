import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { PushDeliveryAction } from '@aicos/contracts';
import { PageHead } from '@/components/bits';
import { api } from '@/server/api';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Notification' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0247: where a Cowork notification lands. The notification itself carries only this link.
 * Signing in is required (an expired session returns here after sign-in); then the API resolves
 * the delivery for the signed-in subscriber and rechecks the exact turn, question, permission
 * request or routine occurrence it announced. Only a still-current episode opens its page; any
 * other answer (ended, another person's or a removed device, lost access) shows the same ended
 * state, which names nothing about the item.
 */
export default async function OpenNotificationPage({
  params,
}: {
  params: Promise<{ tenantId: string; subscriptionId: string; deliveryId: string }>;
}) {
  const { tenantId, subscriptionId, deliveryId } = await params;
  if (!UUID.test(tenantId) || !UUID.test(subscriptionId) || !UUID.test(deliveryId)) notFound();
  const r = await api(
    PushDeliveryAction,
    `/v1/me/push-subscriptions/${subscriptionId}/deliveries/${deliveryId}/action`,
    { tenantId },
  );
  if (r.ok && r.data.state === 'open' && r.data.path?.startsWith(`/t/${tenantId}/`))
    redirect(r.data.path);
  const unavailable = !r.ok && r.status >= 500;
  return (
    <>
      <PageHead
        title={unavailable ? 'This notification could not be checked' : 'No longer available'}
        lede={
          unavailable
            ? 'We could not check this notification right now, so nothing is shown. Try again in a moment.'
            : 'This item is no longer available to you. It may have been answered, finished, changed or moved out of your access. The notification itself named nothing more.'
        }
      />
      <p className="m-0 flex flex-wrap gap-4 px-4 py-3">
        <Link href={`/t/${tenantId}`}>Go to this organization’s home</Link>
        <Link href={`/t/${tenantId}/notifications/${subscriptionId}`}>
          This browser’s notifications
        </Link>
      </p>
    </>
  );
}
