import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import {
  CoworkNotificationPreferences,
  PushDeliveryPage,
  PushSubscriptionList,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { ListPages, Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { DELIVERY_STATE, KIND_LABELS } from '@/components/push-labels';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { loadTenant, must } from '@/server/data';
import { openDeliveryAction } from './delivery-actions';
import { CoworkPreferences } from './cowork-preferences';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Recent deliveries' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0150 "Recent deliveries" for one of the signed-in person's browsers: every recorded
 * delivery, newest planned first, each with its latest known outcome in the ADR-0142 vocabulary.
 * A later success does not hide an earlier skipped or unconfirmed one. Acceptance means the push
 * service took the message; whether the browser showed it is not observed.
 */
export default async function DeviceDeliveriesPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; subscriptionId: string }>;
  searchParams: Promise<{ cursor?: string }>;
}) {
  const { tenantId, subscriptionId } = await params;
  const { cursor } = await searchParams;
  if (!UUID.test(subscriptionId)) notFound();
  const q = new URLSearchParams({ limit: '25' });
  if (cursor) q.set('cursor', cursor);
  const [tenant, devices, page, cowork] = await Promise.all([
    loadTenant(tenantId),
    api(PushSubscriptionList, '/v1/me/push-subscriptions', { tenantId }).then(must),
    api(PushDeliveryPage, `/v1/me/push-subscriptions/${subscriptionId}/deliveries?${q}`, {
      tenantId,
    }).then(must),
    // ADR-0247: this browser's Cowork choices; a failed read is shown, never guessed.
    api(
      CoworkNotificationPreferences,
      `/v1/me/push-subscriptions/${subscriptionId}/cowork-preferences`,
      { tenantId },
    ),
  ]);
  const device = devices.items.find((d) => d.id === subscriptionId);
  // Removed between the two reads (revoked elsewhere, or the push service said it is gone).
  if (!device) notFound();
  const name = device.label ?? 'Unnamed browser';
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> › <span>Notification devices</span> ›{' '}
        <span>{name}</span>
      </nav>
      <PageHead
        title={`Recent deliveries: ${name}`}
        meta={
          <>
            <Mono>{subscriptionId.slice(0, 8)}</Mono>
            <span>
              Registered <span className="tabular-nums">{when(device.createdAt)}</span>
            </span>
          </>
        }
        lede="Each row is one notification planned for this browser and what last happened to it. Accepted means the push service took it; whether the browser then showed it is not recorded. Open current action checks, at that moment, whether its work still waits for you. Revoking the browser removes it and this history."
      />
      <Section id="cowork-h" title="Cowork alerts on this browser">
        {cowork.ok ? (
          <CoworkPreferences
            tenantId={tenantId}
            subscriptionId={subscriptionId}
            deviceName={name}
            endpoint={device.endpointDigest}
            initial={cowork.data}
          />
        ) : (
          <p className="notice error m-4" role="alert">
            {cowork.status === 404
              ? 'This browser is no longer registered. Reload the page.'
              : 'Cowork alert choices could not be loaded right now. Reload the page to try again; nothing was changed.'}
          </p>
        )}
      </Section>
      <Section
        id="deliveries-h"
        title="Recent deliveries"
        {...(cursor || page.nextCursor ? {} : { count: page.items.length })}
      >
        {page.items.length === 0 ? (
          <p className="m-0 px-4 py-5 text-muted-foreground">
            {cursor
              ? 'No older deliveries.'
              : 'No notification has been planned for this browser yet.'}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Outcome</TableHead>
                <TableHead className="max-sm:hidden">About</TableHead>
                <TableHead className="max-sm:hidden">Planned</TableHead>
                <TableHead className="max-sm:hidden">Last attempt</TableHead>
                <TableHead className="pr-4 max-sm:hidden">Attempts</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.items.map((d) => {
                const s = DELIVERY_STATE[d.state];
                const kind = KIND_LABELS[d.kind] ?? d.kind;
                const attempt =
                  d.attemptedAt !== null
                    ? when(d.attemptedAt)
                    : d.attempts > 0
                      ? 'Time not recorded'
                      : 'Not attempted';
                return (
                  <TableRow key={d.id}>
                    <TableCell className="pl-4 align-top whitespace-normal">
                      <span className="grid justify-items-start gap-1">
                        <StatusBadge status={s.status} text={s.text} />
                        <span className="text-[13px] text-muted-foreground">
                          {d.explanation}
                          {d.httpStatus !== null &&
                            (d.state === 'rejected' || d.state === 'retries_exhausted') && (
                              <> (HTTP {d.httpStatus})</>
                            )}
                          {d.nextRetryAt && (
                            <>
                              {' '}
                              Next try <span className="tabular-nums">{when(d.nextRetryAt)}</span>.
                            </>
                          )}
                        </span>
                        <span className="text-[13px] text-muted-foreground sm:hidden">
                          {kind}, Planned <span className="tabular-nums">{when(d.plannedAt)}</span>
                          {', '}
                          {d.attempts === 0 ? (
                            'Not attempted'
                          ) : (
                            <>
                              {d.attempts} {d.attempts === 1 ? 'attempt' : 'attempts'}, last{' '}
                              <span className="tabular-nums">
                                {d.attemptedAt !== null
                                  ? when(d.attemptedAt)
                                  : 'at a time not recorded'}
                              </span>
                            </>
                          )}
                        </span>
                        {/* ADR-0153: resolved on demand for this delivery only. */}
                        <ActionForm
                          id={`open-${d.id}`}
                          action={openDeliveryAction.bind(null, tenantId, subscriptionId, d.id)}
                          fields={[]}
                          submit={
                            <>
                              Open current action
                              <span className="sr-only">
                                {' '}
                                for the {kind} notification planned {when(d.plannedAt)}
                              </span>
                            </>
                          }
                          pending="Checking…"
                          secondary
                          compact
                        />
                      </span>
                    </TableCell>
                    <TableCell className="min-w-28 align-top text-[13px] whitespace-normal max-sm:hidden">
                      {kind}
                    </TableCell>
                    <TableCell className="align-top tabular-nums max-sm:hidden">
                      {when(d.plannedAt)}
                    </TableCell>
                    <TableCell
                      className={`align-top tabular-nums max-sm:hidden ${d.attemptedAt === null ? 'text-muted-foreground' : ''}`}
                    >
                      {attempt}
                    </TableCell>
                    <TableCell className="pr-4 align-top tabular-nums max-sm:hidden">
                      {d.attempts}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        <ListPages
          label="Delivery pages"
          base={`/t/${tenantId}/notifications/${subscriptionId}`}
          cursor={cursor}
          nextCursor={page.nextCursor}
          anchor="deliveries-h"
        />
      </Section>
    </>
  );
}
