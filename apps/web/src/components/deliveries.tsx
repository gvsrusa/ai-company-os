import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { EventDelivery } from '@aicos/contracts';
import { when } from './chrome';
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
  if (items.length === 0) return <p className="empty">No delivery attempts yet.</p>;
  const events = new Map<string, Delivery[]>();
  for (const d of items) events.set(d.eventId, [...(events.get(d.eventId) ?? []), d]);
  return (
    <div className="stack">
      <div className="table-wrap">
        <table>
          <caption className="sr-only">Delivery attempts for {name}, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Event</th>
              <th scope="col">Round, attempt</th>
              <th scope="col">Outcome</th>
              <th scope="col">Response</th>
              <th scope="col">Took</th>
              <th scope="col">When</th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={d.id}>
                <td>
                  {d.eventType} <code>{d.eventId.slice(0, 8)}</code>
                </td>
                <td>
                  {d.round}, {d.attempt}
                </td>
                <td>{OUTCOME[d.outcome]}</td>
                <td>{d.responseStatus ?? d.error ?? '—'}</td>
                <td>{d.durationMs} ms</td>
                <td>{when(d.attemptedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canRetry &&
        [...events.entries()]
          // Newest attempt first: the event's latest round decides whether it can be retried.
          .filter(([, ds]) => ds[0]?.outcome === 'dead_lettered')
          .map(([eventId, ds]) => (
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
  );
}
