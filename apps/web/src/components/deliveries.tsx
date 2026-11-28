import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { EventDelivery } from '@aicos/contracts';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { when } from './chrome';
import { Mono } from './bits';
import { ActionForm } from './action-form';
import { redeliverEventAction } from '@/app/admin-actions';

type Delivery = z.infer<typeof EventDelivery>;

const OUTCOME: Record<Delivery['outcome'], string> = {
  delivered: 'Delivered',
  failed: 'Failed, will retry',
  dead_lettered: 'Dead-lettered: no more automatic retries',
};

/**
 * One subscription's delivery log (newest first, last 100 attempts) grouped by event, with a
 * retry for events whose latest round dead-lettered (owner/admin; ADR-0048).
 */
export function DeliveryLog({
  tenantId,
  companyId,
  subscriptionId,
  name,
  items,
  canRetry,
}: {
  tenantId: string;
  companyId: string;
  subscriptionId: string;
  name: string;
  items: Delivery[];
  canRetry: boolean;
}) {
  if (items.length === 0)
    return <p className="m-0 px-4 py-5 text-muted-foreground">No delivery attempts yet.</p>;
  const events = new Map<string, Delivery[]>();
  for (const d of items) events.set(d.eventId, [...(events.get(d.eventId) ?? []), d]);
  // Newest attempt first: the event's latest round decides whether it can be retried.
  const retryable = canRetry
    ? [...events.entries()].filter(([, ds]) => ds[0]?.outcome === 'dead_lettered')
    : [];
  return (
    <div className="grid gap-3">
      <Table>
        <caption className="sr-only">Delivery attempts for {name}, newest first</caption>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4">Event</TableHead>
            <TableHead>Round, attempt</TableHead>
            <TableHead>Outcome</TableHead>
            <TableHead>Response</TableHead>
            <TableHead>Took</TableHead>
            <TableHead className="pr-4">When</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((d) => (
            <TableRow key={d.id}>
              <TableCell className="pl-4 font-semibold">
                {d.eventType} <Mono>{d.eventId.slice(0, 8)}</Mono>
              </TableCell>
              <TableCell>
                {d.round}, {d.attempt}
              </TableCell>
              <TableCell>{OUTCOME[d.outcome]}</TableCell>
              <TableCell>{d.responseStatus ?? d.error ?? '—'}</TableCell>
              <TableCell>{d.durationMs} ms</TableCell>
              <TableCell className="pr-4">
                <span className="tabular-nums">{when(d.attemptedAt)}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {retryable.length > 0 && (
        <div className="flex flex-wrap gap-2 px-4 pb-3">
          {retryable.map(([eventId, ds]) => (
            <div key={eventId} role="group" aria-label={`Retry event ${eventId.slice(0, 8)}`}>
              <ActionForm
                id={`redeliver-${subscriptionId}-${eventId}`}
                action={redeliverEventAction.bind(
                  null,
                  tenantId,
                  companyId,
                  subscriptionId,
                  eventId,
                )}
                idempotencyKey={randomUUID()}
                submit={`Retry ${ds[0]?.eventType ?? 'event'} ${eventId.slice(0, 8)}`}
                pending="Queuing…"
                fields={[]}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
