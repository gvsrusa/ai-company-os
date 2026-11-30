import Link from 'next/link';
import type { z } from 'zod';
import type { RunnableWork } from '@aicos/contracts';
import { Section, StatusBadge } from '@/components/bits';
import { buttonVariants } from '@/components/ui/button';
import { actionHref, taskHref } from '@/components/setup-actions';

type Work = z.infer<typeof RunnableWork>;

const EMPTY_TEXT: Record<NonNullable<Work['emptyReason']>, string> = {
  no_repository: 'No repository is registered on an application this project owns.',
  no_ready_task: 'No ready task names one of this project’s repositories.',
  no_coding_employee:
    'No active AI employee in this company has workspace_write and a model route.',
};

/**
 * ADR-0152: "Find runnable work" on the project Tasks tab. A link reads the scan (nothing is
 * started, authorized or reserved); the answer names the first task and AI employee whose run
 * preview passes, their repository and a link to that populated preview, or the closest blocked
 * pair with its remedy, and whether more pairs remain to check or every pair was checked.
 */
export function RunnableWorkSection({
  base,
  here,
  work,
  unread,
}: {
  base: string;
  /** The project page, for the find and continue links. */
  here: string;
  /** The scan's answer; null until the reader asks. */
  work: Work | null;
  /** The scan could not be read (a problem other than a refused continuation). */
  unread?: boolean;
}) {
  const find = (cursor?: string) =>
    `${here}?${new URLSearchParams({ find: '1', ...(cursor ? { findCursor: cursor } : {}) }).toString()}#runnable-h`;
  const scan = work?.scan;
  const pairs = (n: number) => `${n} task and employee pair${n === 1 ? '' : 's'}`;
  return (
    <Section
      id="runnable-h"
      title="Find runnable work"
      className="mb-5"
      action={
        work ? (
          work.outcome === 'runnable' ? (
            <StatusBadge status="succeeded" text="Can start" />
          ) : work.outcome === 'blocked' ? (
            <StatusBadge status="blocked" text={scan?.complete ? 'None can start' : 'Not yet'} />
          ) : null
        ) : (
          <Link
            data-slot="button"
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
            href={find()}
          >
            Find runnable work
          </Link>
        )
      }
    >
      {!work && (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          {unread
            ? 'The scan could not be read. Try again.'
            : 'Checks this project’s ready coding tasks with each AI employee who can change code, using the checks a run start makes. Nothing starts until you submit the run form.'}
        </p>
      )}
      {work && scan?.restarted && (
        <p className="m-0 border-b px-4 py-2 text-[13px] text-muted-foreground">
          The tasks, employees or execution policy changed since the last page, so this is a fresh
          scan.
        </p>
      )}
      {work && scan && scan.recovered.length > 0 && (
        <p className="m-0 border-b px-4 py-2 text-[13px] text-muted-foreground">
          {scan.recovered.map((a) => a.name).join(', ')}{' '}
          {scan.recovered.length === 1 ? 'can' : 'can each'} run again since the last page, so the
          scan went back to the pairs it had skipped for{' '}
          {scan.recovered.length === 1 ? 'them' : 'these employees'}.
        </p>
      )}
      {work?.match && (
        <div className="grid gap-2 px-4 py-3">
          <p className="m-0">
            <strong className="font-semibold">{work.match.agent.name}</strong> can start{' '}
            <Link href={`${base}/task/${work.match.task.id}`}>“{work.match.task.title}”</Link> in{' '}
            <span className="font-mono text-[13px]">{work.match.repository.name}</span>
            {work.match.workerPool
              ? ` on the private worker pool ${work.match.workerPool.name}`
              : ' on the platform worker'}
            , with {work.match.modelRoutes.join(', ') || 'no model route'}.
          </p>
          <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
            {scan && scan.checked > 1
              ? `Checked ${pairs(scan.checked)} to find one that can start. `
              : ''}
            The run form checks again when you submit it.
          </p>
          <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
            {work.match.startPermitted ? (
              <Link
                data-slot="button"
                className={buttonVariants({ variant: 'default', size: 'sm' })}
                href={taskHref(base, {
                  type: 'task',
                  id: work.match.task.id,
                  agentId: work.match.agent.id,
                  repositoryId: work.match.repository.id,
                })}
              >
                {work.match.startLabel}
              </Link>
            ) : (
              <span className="text-[13px] text-muted-foreground">{work.match.startLabel}.</span>
            )}
            <Link href={find()}>Find again</Link>
          </p>
        </div>
      )}
      {work?.best && scan && (
        <div className="grid gap-2 px-4 py-3">
          <p className="m-0">
            {scan.complete
              ? `None of the ${pairs(scan.candidates)} can start now.`
              : `Judged ${scan.judged} of ${pairs(scan.candidates)} (${scan.checked} run ${
                  scan.checked === 1 ? 'preview' : 'previews'
                }); none can start yet.`}{' '}
            Closest: <strong className="font-semibold">{work.best.agent.name}</strong> on{' '}
            <Link href={`${base}/task/${work.best.task.id}`}>“{work.best.task.title}”</Link>.
          </p>
          {work.best.blockers.length > 0 ? (
            <ul className="m-0 pl-5 text-muted-foreground">
              {work.best.blockers.map((b) => (
                <li key={b.code}>{b.message}</li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-muted-foreground">
              A run of {work.best.agent.name} would not have workspace_write.
            </p>
          )}
          <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
            {scan.cursor && (
              <Link
                data-slot="button"
                className={buttonVariants({ variant: 'default', size: 'sm' })}
                href={find(scan.cursor)}
              >
                Check more pairs
              </Link>
            )}
            {work.best.remedy &&
              (work.best.remedy.permitted ? (
                <Link
                  data-slot="button"
                  className={buttonVariants({
                    variant: scan.cursor ? 'outline' : 'default',
                    size: 'sm',
                  })}
                  href={actionHref(base, work.companyId, work.best.remedy)}
                >
                  {work.best.remedy.label}
                </Link>
              ) : (
                <span className="text-[13px] text-muted-foreground">{work.best.remedy.label}.</span>
              ))}
            {!scan.cursor && <Link href={find()}>Find again</Link>}
          </p>
        </div>
      )}
      {work?.outcome === 'none' && work.emptyReason && (
        <p className="m-0 flex flex-wrap items-center gap-x-3 px-4 py-3">
          <span>{EMPTY_TEXT[work.emptyReason]}</span>
          {work.emptyReason === 'no_coding_employee' && (
            <Link href={`${base}/c/${work.companyId}/agents#agents-h`}>Open AI employees</Link>
          )}
          {work.emptyReason === 'no_repository' && (
            <Link href={`${base}/c/${work.companyId}/portfolio`}>Open the portfolio</Link>
          )}
          <Link href={find()}>Find again</Link>
        </p>
      )}
      {work && work.authorized.length > 0 && (
        <p className="m-0 border-t px-4 py-2 text-[13px] text-muted-foreground">
          Not checked:{' '}
          {work.authorized.length === 1 ? 'a run authorization starts' : 'run authorizations start'}{' '}
          {work.authorized.map((t, i) => (
            <span key={t.id}>
              {i > 0 && ', '}
              <Link href={`${base}/task/${t.id}`}>“{t.title}”</Link>
            </span>
          ))}{' '}
          when{' '}
          {work.authorized.length === 1 ? 'its dependencies clear' : 'their dependencies clear'}.
        </p>
      )}
    </Section>
  );
}
