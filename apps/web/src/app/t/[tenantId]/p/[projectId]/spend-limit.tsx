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
import { api } from '@/server/api';
import { must } from '@/server/data';
import { monthLabel } from '../../operations/spend';

/**
 * The project's hard monthly model-spend limit (ADR-0069): what this UTC month settled and
 * holds, what is left, and the run or plan draft behind each hold. Shown only when a limit is
 * stored or the month holds money; the limit is set on Operations → Usage.
 */
export async function SpendLimitSection({
  tenantId,
  projectId,
}: {
  tenantId: string;
  projectId: string;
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
      </dl>
      <p className="m-0 max-w-[80ch] border-b px-4 py-3 text-muted-foreground">
        Every paid model call reserves its upper bound before it is sent and is refused if it does
        not fit. A hold is released or settled from the provider’s usage; one whose call may have
        been billed (a timeout, a lost answer) stays held in full. Charges count in the UTC month
        the call was authorized.
        {l.deferral && ` ${l.deferral.message}`}
      </p>
      {l.holds.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">Nothing is held this month.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Held for</TableHead>
              <TableHead className="max-sm:hidden">Model</TableHead>
              <TableHead className="max-sm:hidden">Since</TableHead>
              <TableHead className={`${num} pr-4`}>Held</TableHead>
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
                <TableCell className={`${num} pr-4`}>{usd(x.reservedMicros)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Section>
  );
}
