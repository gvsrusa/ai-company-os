import Link from 'next/link';
import { OutstandingHoldPage } from '@aicos/contracts';
import { usd, when } from '@/components/chrome';
import { Section } from '@/components/bits';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { FormOverlay } from '@/components/overlay';
import { api } from '@/server/api';
import { monthLabel, recentMonths } from '../../operations/spend';
import { ReconcileHoldForm } from './reconcile-hold';

const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const STATES = ['held', 'ambiguous'] as const;
type HoldState = (typeof STATES)[number];
const PAGE = 50;

const RECEIPT = {
  available: 'Provider receipt can be looked up',
  call_in_progress: 'Call in progress; the worker settles or releases it',
  no_provider_response: 'No provider response arrived; no receipt to match',
  unsupported_route: 'This route’s usage records cannot be read back',
} as const;

/** Only well-formed filters reach the API; anything else reads as "not filtered". */
export function holdFilters(raw: { holds?: string; holdsMonth?: string; holdsState?: string }) {
  return {
    cursor: raw.holds && raw.holds.length <= 512 ? raw.holds : undefined,
    month: raw.holdsMonth && MONTH.test(raw.holdsMonth) ? raw.holdsMonth : undefined,
    state: STATES.find((s) => s === raw.holdsState) as HoldState | undefined,
  };
}

/**
 * Outstanding holds of every UTC month (ADR-0090): unresolved paid-call holds, oldest first, so
 * a receipt that arrives after month-end can still be found and reconciled. Each hold names the
 * month it counts in; the balance of each listed month is shown apart from the current one.
 */
export async function OutstandingHoldsSection({
  tenantId,
  projectId,
  manage = false,
  cursor,
  month,
  state,
}: {
  tenantId: string;
  projectId: string;
  /** Owners and admins may reconcile an ambiguous hold (ADR-0083). */
  manage?: boolean;
  cursor?: string | undefined;
  month?: string | undefined;
  state?: HoldState | undefined;
}) {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (month) q.set('month', month);
  if (state) q.set('state', state);
  if (cursor) q.set('cursor', cursor);
  const r = await api(
    OutstandingHoldPage,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit/holds?${q}`,
    { tenantId },
  );
  const filtered = Boolean(month || state || cursor);
  if (r.ok && r.data.items.length === 0 && !filtered) return null;
  const base = `/t/${tenantId}`;
  const here = `${base}/p/${projectId}`;
  const link = (over: Record<string, string | undefined>) => {
    const s = new URLSearchParams({ tab: 'activity' });
    for (const [k, v] of Object.entries({ holdsMonth: month, holdsState: state, ...over }))
      if (v) s.set(k, v);
    return `${here}?${s}#holds-h`;
  };
  const months = recentMonths(24);
  const num = 'text-right tabular-nums';
  return (
    <Section id="holds-h" title="Outstanding holds">
      <form
        method="get"
        action={`${here}#holds-h`}
        aria-label="Filter outstanding holds"
        className="flex flex-wrap items-end gap-3 border-b px-4 py-3"
      >
        <input type="hidden" name="tab" value="activity" />
        <div className="field min-w-44 sm:max-w-56">
          <label htmlFor="holds-month">Month (UTC)</label>
          <select id="holds-month" name="holdsMonth" defaultValue={month ?? ''}>
            <option value="">All months</option>
            {(month && !months.includes(month) ? [month, ...months] : months).map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
        </div>
        <div className="field min-w-44 sm:max-w-56">
          <label htmlFor="holds-state">State</label>
          <select id="holds-state" name="holdsState" defaultValue={state ?? ''}>
            <option value="">All unresolved</option>
            <option value="ambiguous">May have been billed</option>
            <option value="held">Call in progress</option>
          </select>
        </div>
        <Button type="submit" variant="outline" size="lg">
          Show holds
        </Button>
      </form>
      {!r.ok ? (
        <p className="m-0 px-4 py-3 text-destructive">
          {r.problem.code === 'invalid_cursor'
            ? 'This page of holds is no longer valid. '
            : 'Outstanding holds could not be loaded. '}
          <Link href={link({})}>Show the first page</Link>
        </p>
      ) : (
        <>
          <p className="m-0 max-w-[80ch] border-b px-4 py-3 text-muted-foreground">
            Paid calls whose charge is not settled yet, oldest first, from every month. A settlement
            counts in the UTC month the call was authorized, never in the current month.
          </p>
          <dl className="kv border-b px-4 py-3">
            {r.data.balances.map((b) => (
              <div key={b.month} className="contents">
                <dt>
                  {monthLabel(b.month)}
                  {b.current && <span className="text-muted-foreground"> (current)</span>}
                </dt>
                <dd className="tabular-nums">
                  {usd(b.settledMicros)} settled, {usd(b.heldMicros)} held
                </dd>
              </div>
            ))}
          </dl>
          {r.data.items.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              {month
                ? `Nothing is outstanding from ${monthLabel(month)}.`
                : 'Nothing is outstanding.'}
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Held for</TableHead>
                  <TableHead className="max-sm:hidden">Counts in</TableHead>
                  <TableHead className="max-sm:hidden">Model</TableHead>
                  <TableHead className="max-sm:hidden">Receipt</TableHead>
                  <TableHead className={`${num} ${manage ? '' : 'pr-4'}`}>Held</TableHead>
                  {manage && (
                    <TableHead className="pr-4">
                      <span className="sr-only">Action</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {r.data.items.map((x) => (
                  <TableRow key={x.reservationId} className="align-top">
                    <TableCell className="pl-4 whitespace-normal">
                      {x.source.kind === 'task_run' ? (
                        <Link href={`${base}/run/${x.source.runId}`}>
                          Run of {x.source.taskTitle || 'a task'}
                        </Link>
                      ) : (
                        <Link href={`${base}/o/${x.source.objectiveId}`}>
                          Plan draft for {x.source.objectiveTitle || 'an objective'}
                        </Link>
                      )}
                      <span className="block text-[13px] text-muted-foreground">
                        {x.state === 'ambiguous'
                          ? 'May have been billed; kept in full'
                          : 'Call in progress'}
                        {', '}
                        {when(x.createdAt)}
                      </span>
                      <span className="block text-[13px] text-muted-foreground sm:hidden">
                        {monthLabel(x.month)}, {x.route}
                        <span className="block">{RECEIPT[x.receipt]}</span>
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:hidden">{monthLabel(x.month)}</TableCell>
                    <TableCell className="max-sm:hidden">
                      <code className="break-all">{x.route}</code>
                    </TableCell>
                    <TableCell className="max-sm:hidden whitespace-normal">
                      {RECEIPT[x.receipt]}
                    </TableCell>
                    <TableCell className={`${num} ${manage ? '' : 'pr-4'}`}>
                      {usd(x.reservedMicros)}
                    </TableCell>
                    {manage && (
                      <TableCell className="pr-4 text-right">
                        {x.state === 'ambiguous' && (
                          <FormOverlay
                            trigger="Reconcile"
                            size="sm"
                            title={`Reconcile a held call from ${monthLabel(x.month)}`}
                            description="Settle this hold from the provider’s own usage record of the call’s answer. It settles in the month the call was authorized. A total, an invoice or an estimate is not used; without a matching record the hold stays in full."
                          >
                            <ReconcileHoldForm
                              tenantId={tenantId}
                              projectId={projectId}
                              reservationId={x.reservationId}
                            />
                          </FormOverlay>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          {(cursor || r.data.nextCursor) && (
            <nav
              aria-label="Outstanding holds pages"
              className="flex flex-wrap gap-x-4 border-t px-4 py-2"
            >
              {cursor && <Link href={link({})}>First page</Link>}
              {r.data.nextCursor && (
                <Link href={link({ holds: r.data.nextCursor })}>Next {PAGE} holds</Link>
              )}
            </nav>
          )}
        </>
      )}
    </Section>
  );
}
