import Link from 'next/link';
import type { z } from 'zod';
import type { DeliveryCost } from '@aicos/contracts';
import { usd, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { monthLabel } from './spend';

const n = (v: number) => v.toLocaleString('en-US');
const SOURCE = {
  ledger: 'Spend ledger',
  run_summary: 'Run summary',
  partial: 'Partly in the ledger',
} as const;
const num = 'text-right tabular-nums';

/**
 * Operations → Usage → "Cost per accepted task" (OPS-002): what the model work behind each task
 * accepted in the month cost, every attempt up to acceptance included. The average is over fully
 * priced tasks only and says over how many; runs without a cost figure are counted, never zero.
 */
export function DeliveryCostSection({
  tenantId,
  cost,
}: {
  tenantId: string;
  cost: z.infer<typeof DeliveryCost>;
}) {
  const here = `/t/${tenantId}/operations?tab=usage&month=${cost.month}`;
  const avg = (micros: number | null, over: number) =>
    micros === null ? (
      <span className="text-muted-foreground">No fully priced task</span>
    ) : (
      <>
        {usd(micros)}
        <span className="block text-[13px] text-muted-foreground">
          over {n(over)} {over === 1 ? 'task' : 'tasks'}
        </span>
      </>
    );
  const drill = cost.drillDown;
  const drillName = drill && cost.items.find((i) => i.projectId === drill.projectId)?.projectName;
  return (
    <Section
      id="delivery-h"
      title={`Cost per accepted task, ${monthLabel(cost.month)}`}
      className="mb-5"
    >
      <div className="border-b px-4 py-3">
        <p className="m-0 max-w-[80ch] text-muted-foreground">
          Tasks accepted in this UTC calendar month, with the known model charge of every run up to
          acceptance, failed attempts included. A run in the spend ledger is priced from its settled
          calls, fallback calls and later reconciliations included; an earlier run from its recorded
          cost. The average covers fully priced tasks only: at least one run, and every run
          accounted for. Choose a project to list its tasks and attempts.
          {cost.totals.runsWithoutCost > 0 &&
            ` ${n(cost.totals.runsWithoutCost)} ${cost.totals.runsWithoutCost === 1 ? 'run is' : 'runs are'} not fully accounted for; ${cost.totals.runsWithoutCost === 1 ? 'it is' : 'they are'} not counted as zero.`}
          {cost.totals.unresolvedExposureMicros > 0 &&
            ` Unresolved paid calls still hold ${usd(cost.totals.unresolvedExposureMicros)}; that is an upper bound, not a charge.`}
        </p>
      </div>
      {cost.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No task was accepted in this month.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Project</TableHead>
              <TableHead className={num}>Accepted</TableHead>
              <TableHead className={num}>Average per task</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Known cost</TableHead>
              <TableHead className={`${num} max-sm:hidden`}>Without runs</TableHead>
              <TableHead className={`${num} pr-4 max-sm:hidden`}>Runs not accounted</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {cost.items.map((i) => (
              <TableRow key={i.projectId} className="align-top">
                <TableCell className="pl-4 whitespace-normal">
                  <Link
                    className="font-semibold text-foreground"
                    href={`${here}&project=${i.projectId}#delivery-tasks-h`}
                    aria-current={drill?.projectId === i.projectId ? 'true' : undefined}
                  >
                    {i.projectName}
                    <span className="sr-only">: accepted tasks and their runs</span>
                  </Link>
                  <span className="block text-[13px] text-muted-foreground">{i.companyName}</span>
                  <span className="mt-1 block text-[13px] text-muted-foreground tabular-nums sm:hidden">
                    Known {usd(i.knownCostMicros)}
                    {i.withoutRuns > 0 && ` · ${n(i.withoutRuns)} without runs`}
                    {i.runsWithoutCost > 0 && ` · ${n(i.runsWithoutCost)} runs not accounted`}
                  </span>
                </TableCell>
                <TableCell className={num}>{n(i.accepted)}</TableCell>
                <TableCell className={num}>{avg(i.averageCostMicros, i.fullyPriced)}</TableCell>
                <TableCell className={`${num} max-sm:hidden`}>{usd(i.knownCostMicros)}</TableCell>
                <TableCell className={`${num} max-sm:hidden`}>{n(i.withoutRuns)}</TableCell>
                <TableCell className={`${num} pr-4 max-sm:hidden`}>
                  {n(i.runsWithoutCost)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {cost.items.length > 0 && (
        <p className="m-0 border-t px-4 py-2 text-muted-foreground tabular-nums">
          {n(cost.totals.accepted)} accepted · known cost {usd(cost.totals.knownCostMicros)} ·
          average{' '}
          {cost.totals.averageCostMicros === null
            ? 'not available'
            : `${usd(cost.totals.averageCostMicros)} over ${n(cost.totals.fullyPriced)} fully priced`}
          {cost.totals.unresolvedExposureMicros > 0 &&
            ` · ${usd(cost.totals.unresolvedExposureMicros)} unresolved`}
        </p>
      )}
      {drill && (
        <section aria-labelledby="delivery-tasks-h" className="border-t">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-muted/50 px-4 py-2">
            <h3 id="delivery-tasks-h" className="m-0 text-sm font-semibold" tabIndex={-1}>
              Accepted tasks in {drillName ?? 'this project'}
            </h3>
            <Link href={`${here}#delivery-h`}>Close</Link>
          </div>
          {drill.tasks.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              No task of this project was accepted in this month.
            </p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {drill.tasks.map((x) => (
                <li key={x.taskId} className="px-4 py-2">
                  <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <Link
                      className="min-w-40 flex-1 font-medium text-foreground no-underline hover:underline focus-visible:underline"
                      href={`/t/${tenantId}/task/${x.taskId}`}
                    >
                      {x.title}
                    </Link>
                    <span className="tabular-nums">
                      {usd(x.knownCostMicros)}
                      {!x.fullyPriced && (
                        <span className="text-muted-foreground">
                          {x.attempts.length === 0
                            ? ' · no runs'
                            : ` · ${n(x.runsWithoutCost)} not accounted`}
                          {x.unresolvedExposureMicros > 0 &&
                            ` · ${usd(x.unresolvedExposureMicros)} unresolved`}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="block text-[13px] text-muted-foreground">
                    Accepted {when(x.acceptedAt)}
                  </span>
                  {x.attempts.length > 0 && (
                    <ol className="m-0 mt-1 grid list-none gap-1 p-0 text-[13px]">
                      {x.attempts.map((a, k) => (
                        <li key={a.id} className="flex flex-wrap items-center gap-x-2">
                          <Link href={`/t/${tenantId}/run/${a.id}`}>
                            Attempt {k + 1}
                            <span className="sr-only"> on {x.title}</span>
                          </Link>
                          <StatusBadge status={a.state} />
                          <span className="tabular-nums">
                            {a.costMicros === null ? (
                              <span className="text-muted-foreground">No cost recorded</span>
                            ) : (
                              usd(a.costMicros)
                            )}
                          </span>
                          <span className="text-muted-foreground">
                            {SOURCE[a.costSource]} · {when(a.createdAt)}
                          </span>
                          {a.unresolvedCalls > 0 && (
                            <span className="basis-full text-muted-foreground">
                              {n(a.unresolvedCalls)} paid{' '}
                              {a.unresolvedCalls === 1 ? 'call is' : 'calls are'} unresolved,
                              holding {usd(a.exposureMicros)}
                              {a.exposureUnbounded && ' (one had no upper bound)'}
                            </span>
                          )}
                          {a.costSource === 'partial' && (
                            <span className="basis-full text-muted-foreground">
                              Started outside the spend ledger and partly recorded in it; the larger
                              of the two incomplete figures is shown.
                            </span>
                          )}
                          {a.corrections.map((c) => (
                            <span
                              key={c.reservationId}
                              className="basis-full text-muted-foreground"
                            >
                              Includes {usd(c.settledMicros)} settled from a provider receipt{' '}
                              {when(c.reconciledAt)}, counted in {monthLabel(c.month)}
                            </span>
                          ))}
                        </li>
                      ))}
                    </ol>
                  )}
                </li>
              ))}
            </ul>
          )}
          {drill.truncated && (
            <p className="m-0 border-t px-4 py-2 text-muted-foreground">
              Showing the 200 most recently accepted tasks.
            </p>
          )}
        </section>
      )}
    </Section>
  );
}
