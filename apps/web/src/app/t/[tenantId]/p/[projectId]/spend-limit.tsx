import Link from 'next/link';
import { ProjectSpendLimit } from '@aicos/contracts';
import { usd, when } from '@/components/chrome';
import { Section } from '@/components/bits';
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
import { must } from '@/server/data';
import { monthLabel } from '../../operations/spend';
import { ReconcileHoldForm } from './reconcile-hold';

/**
 * The project's hard monthly model-spend limit (ADR-0069): what this UTC month settled and
 * holds, what is left, and the run or plan draft behind each hold. Shown only when a limit is
 * stored or the month holds money; the limit is set on Operations → Usage.
 */
export async function SpendLimitSection({
  tenantId,
  projectId,
  manage = false,
}: {
  tenantId: string;
  projectId: string;
  /** Owners and admins may reconcile an ambiguous hold from provider usage (ADR-0083). */
  manage?: boolean;
}) {
  const l = await api(
    ProjectSpendLimit,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-limit`,
    { tenantId },
  ).then(must);
  if (l.limitMicros === null && l.holds.length === 0) return null;
  const base = `/t/${tenantId}`;
  const num = 'text-right tabular-nums';
  return (
    <Section id="spend-limit-h" title={`Model spend, ${monthLabel(l.month)}`}>
      <dl className="kv border-b px-4 py-3">
        <dt>Hard limit</dt>
        <dd>
          {l.limitMicros === null ? (
            <span className="text-muted-foreground">None</span>
          ) : l.activeThisMonth ? (
            usd(l.limitMicros)
          ) : l.enforcedThisMonth ? (
            <>
              {usd(l.limitMicros)}{' '}
              <span className="text-muted-foreground">enforced, not yet active</span>
            </>
          ) : (
            <>
              {usd(l.limitMicros)}{' '}
              <span className="text-muted-foreground">
                from {monthLabel(l.effectiveMonth ?? l.month)}
              </span>
            </>
          )}
        </dd>
        <dt>Settled</dt>
        <dd className="tabular-nums">{usd(l.settledMicros)}</dd>
        <dt>Held</dt>
        <dd className="tabular-nums">{usd(l.heldMicros)}</dd>
        {l.availableMicros !== null && (
          <>
            <dt>Available</dt>
            <dd className="tabular-nums">{usd(l.availableMicros)}</dd>
          </>
        )}
        <dt>Spend-ledger workers</dt>
        <dd>
          {WORKER_STATE[l.ledgerWorkers.state]}
          {l.ledgerWorkers.state !== 'online' && waitingText(l.ledgerWorkers) && (
            <span className="block text-[13px] text-muted-foreground">
              {waitingText(l.ledgerWorkers)} in the queue until one is running. It is never handed
              to an older worker.
            </span>
          )}
        </dd>
      </dl>
      <p className="m-0 max-w-[80ch] border-b px-4 py-3 text-muted-foreground">
        Every paid model call reserves its upper bound before it is sent and is refused if it does
        not fit. A hold is released or settled from the provider’s usage; one whose call may have
        been billed (a timeout, a lost answer) stays held in full. Charges count in the UTC month
        the call was authorized.
        {l.deferral && ` ${l.deferral.message}`}
      </p>
      {l.unfencedWork.length > 0 && (
        <>
          <p className="m-0 border-b px-4 py-3">
            Outside the spend ledger ({l.unfencedWorkTotal}
            {l.unfencedWorkTotal > l.unfencedWork.length
              ? `, oldest ${l.unfencedWork.length} shown`
              : ''}
            )
            <span className="block text-[13px] text-muted-foreground">
              Started on an earlier version or on a private pool; each can still send a model
              request that is not reserved against this limit.
            </span>
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Work</TableHead>
                <TableHead className="pr-4 max-sm:hidden">Since</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {l.unfencedWork.map((w) => (
                <TableRow
                  key={
                    w.kind === 'pool_job' ? w.jobId : w.kind === 'task_run' ? w.runId : w.draftId
                  }
                >
                  <TableCell className="pl-4 whitespace-normal">
                    {w.kind === 'planning_run' ? (
                      <Link href={`${base}/o/${w.objectiveId}`}>
                        Plan draft for {w.objectiveTitle || 'an objective'}
                      </Link>
                    ) : (
                      <Link href={`${base}/run/${w.runId}`}>Run of {w.taskTitle || 'a task'}</Link>
                    )}
                    <span className="block text-[13px] text-muted-foreground">
                      {w.kind === 'task_run'
                        ? `Earlier version, ${w.state}`
                        : w.kind === 'planning_run'
                          ? 'Earlier version, generating'
                          : `Paid private-pool job, ${w.status}`}
                      <span className="sm:hidden"> · {when(w.createdAt)}</span>
                    </span>
                  </TableCell>
                  <TableCell className="pr-4 max-sm:hidden">
                    <span className="tabular-nums">{when(w.createdAt)}</span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
      {l.holds.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">Nothing is held this month.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Held for</TableHead>
              <TableHead className="max-sm:hidden">Model</TableHead>
              <TableHead className="max-sm:hidden">Since</TableHead>
              <TableHead className={`${num} ${manage ? '' : 'pr-4'}`}>Held</TableHead>
              {manage && (
                <TableHead className="pr-4">
                  <span className="sr-only">Action</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {l.holds.map((x) => (
              <TableRow key={x.reservationId}>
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
                  </span>
                  <span className="block text-[13px] text-muted-foreground sm:hidden">
                    {x.route} · {when(x.createdAt)}
                  </span>
                </TableCell>
                <TableCell className="max-sm:hidden">
                  <code className="break-all">{x.route}</code>
                </TableCell>
                <TableCell className="max-sm:hidden">
                  <span className="tabular-nums">{when(x.createdAt)}</span>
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
                        title="Reconcile a held call"
                        description="Settle this hold from the provider’s own usage record of the call’s answer. A total, an invoice or an estimate is not used; without a matching record the hold stays in full."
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
    </Section>
  );
}

const WORKER_STATE = {
  online: 'Running',
  offline: 'None running',
  unknown: 'Unknown (the execution service did not answer)',
} as const;

function waitingText(w: { waitingTaskRuns: number; waitingPlanningRuns: number }): string | null {
  const parts = [
    w.waitingTaskRuns && `${w.waitingTaskRuns} task run${w.waitingTaskRuns === 1 ? '' : 's'}`,
    w.waitingPlanningRuns &&
      `${w.waitingPlanningRuns} planning run${w.waitingPlanningRuns === 1 ? '' : 's'}`,
  ].filter(Boolean);
  if (!parts.length) return null;
  return `${parts.join(' and ')} ${parts.length === 1 && (w.waitingTaskRuns || w.waitingPlanningRuns) === 1 ? 'waits' : 'wait'}`;
}
