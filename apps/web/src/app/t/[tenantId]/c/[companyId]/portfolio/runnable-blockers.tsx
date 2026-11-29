import Link from 'next/link';
import type { z } from 'zod';
import type { RunnableBlockers } from '@aicos/contracts';
import { Section, StatusBadge } from '@/components/bits';
import { buttonVariants } from '@/components/ui/button';
import { actionHref, taskHref } from '@/components/setup-actions';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Counted } from './holding-up';

type Found = z.infer<typeof RunnableBlockers>;

const EMPTY_TEXT: Record<NonNullable<Found['emptyReason']>, string> = {
  no_blocking_task: 'No open task holds up another task, so there is no blocker to run.',
  no_ready_coding_blocker:
    'None of the tasks holding work up is ready, names a repository of its project and is free of a run authorization.',
  no_coding_employee:
    'No active AI employee in this company has workspace_write and a model route.',
};
const n = (v: number) => v.toLocaleString('en-US');
const tasks = (c: number) => `${n(c)} ${c === 1 ? 'task' : 'tasks'}`;
const quiet = 'text-foreground no-underline hover:underline focus-visible:underline';

/** The link that asks for the scan (or continues it): reading it starts nothing. */
export function findBlockersHref(here: string, cursor?: string) {
  const q = new URLSearchParams({ blockers: '1', ...(cursor ? { blockersCursor: cursor } : {}) });
  return `${here}?${q.toString()}#runnable-blockers-h`;
}

/**
 * ADR-0165: "Find runnable blockers" on the company blocker view. Read only when asked: the tasks
 * holding work up that an AI employee can start now (the run-start checks), most sole-blocked
 * work first, each with the employee, the tasks it alone still blocks and a link to the populated
 * run preview. Nothing is started, authorized or reserved; the run form checks again on submit.
 */
export function RunnableBlockersSection({
  base,
  here,
  found,
}: {
  base: string;
  /** The portfolio page, for the find and continue links. */
  here: string;
  /** The scan's answer; null when it could not be read. */
  found: Found | null;
}) {
  const scan = found?.scan;
  return (
    <Section
      id="runnable-blockers-h"
      title="Runnable blockers"
      {...(found ? { count: found.items.length } : {})}
      action={
        found ? (
          found.items.length > 0 ? (
            <StatusBadge status="succeeded" text="Can start" />
          ) : found.closest ? (
            <StatusBadge status="blocked" text={scan?.complete ? 'None can start' : 'Not yet'} />
          ) : null
        ) : null
      }
    >
      {!found && (
        <p className="m-0 flex flex-wrap items-center gap-x-3 px-4 py-3 text-muted-foreground">
          <span>The blocker scan could not be read.</span>
          <Link href={findBlockersHref(here)}>Try again</Link>
        </p>
      )}
      {found && found.items.length > 0 && (
        <>
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            Tasks holding work up that an AI employee can start now, checked with the checks a run
            start makes. Ranked by the tasks each is the only blocker left for, then by all the work
            it holds up. Nothing starts until you submit the run form, which checks again.
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Task</TableHead>
                <TableHead className="max-sm:hidden">AI employee</TableHead>
                <TableHead className="max-sm:hidden">Only blocker left for</TableHead>
                <TableHead className="max-md:hidden">Holds up</TableHead>
                <TableHead className="pr-4">
                  <span className="sr-only">Run preview</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {found.items.map((i) => (
                <TableRow key={i.task.id} className="align-top">
                  <TableCell className="pl-4 whitespace-normal">
                    <Link className={`font-semibold ${quiet}`} href={`${base}/task/${i.task.id}`}>
                      {i.task.title}
                    </Link>
                    <span className="mt-0.5 block text-[13px] text-muted-foreground">
                      {i.projectName} · <span className="font-mono">{i.repository.name}</span>
                    </span>
                    <span className="mt-1 block text-[13px] text-muted-foreground sm:hidden">
                      {i.agent.name} can start it. Only blocker left for{' '}
                      {i.partial ? 'at least ' : ''}
                      {tasks(i.soleBlockerTasks)}; holds up {i.partial ? 'at least ' : ''}
                      {tasks(i.downstreamTasks)}.
                    </span>
                  </TableCell>
                  <TableCell className="whitespace-normal max-sm:hidden">
                    {i.agent.name}
                    <span className="block text-[13px] text-muted-foreground">
                      {i.workerPool ? `Pool ${i.workerPool.name}` : 'Platform worker'}
                    </span>
                  </TableCell>
                  <TableCell className="max-sm:hidden">
                    <Counted
                      count={i.soleBlockerTasks}
                      one="task"
                      listed={i.soleBlocker.map((t) => ({
                        id: t.id,
                        name: t.title,
                        href: `${base}/task/${t.id}`,
                      }))}
                      label={`tasks only ${i.task.title} still blocks`}
                    />
                  </TableCell>
                  <TableCell className="tabular-nums max-md:hidden">
                    {i.partial ? 'At least ' : ''}
                    {tasks(i.downstreamTasks)}
                  </TableCell>
                  <TableCell className="pr-4">
                    {i.startPermitted ? (
                      <Link
                        data-slot="button"
                        className={buttonVariants({ variant: 'outline', size: 'sm' })}
                        href={taskHref(base, {
                          type: 'task',
                          id: i.task.id,
                          agentId: i.agent.id,
                          repositoryId: i.repository.id,
                        })}
                      >
                        Open run preview
                        <span className="sr-only">
                          {' '}
                          of {i.agent.name} on {i.task.title}
                        </span>
                      </Link>
                    ) : (
                      <span className="text-[13px] text-muted-foreground">{i.startLabel}.</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
      {found?.closest && scan && (
        <div className="grid gap-2 px-4 py-3">
          <p className="m-0">
            {scan.complete
              ? 'None of the ready blocking tasks can start now.'
              : `None of the blocking tasks checked so far can start (${n(scan.checked)} run ${
                  scan.checked === 1 ? 'preview' : 'previews'
                }).`}{' '}
            Closest: <strong className="font-semibold">{found.closest.agent.name}</strong> on{' '}
            <Link href={`${base}/task/${found.closest.task.id}`}>“{found.closest.task.title}”</Link>
            , the only blocker left for {tasks(found.closest.soleBlockerTasks)}.
          </p>
          {found.closest.blockers.length > 0 ? (
            <ul className="m-0 pl-5 text-muted-foreground">
              {found.closest.blockers.map((b) => (
                <li key={b.code}>{b.message}</li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-muted-foreground">
              A run of {found.closest.agent.name} would not have workspace_write.
            </p>
          )}
          {found.closest.remedy &&
            (found.closest.remedy.permitted ? (
              <p className="m-0">
                <Link
                  data-slot="button"
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  href={actionHref(base, found.companyId, found.closest.remedy)}
                >
                  {found.closest.remedy.label}
                </Link>
              </p>
            ) : (
              <p className="m-0 text-[13px] text-muted-foreground">{found.closest.remedy.label}.</p>
            ))}
        </div>
      )}
      {found && found.emptyReason && (
        <p className="m-0 px-4 py-3">{EMPTY_TEXT[found.emptyReason]}</p>
      )}
      {found && found.authorized.length > 0 && (
        <p className="m-0 border-t px-4 py-2 text-[13px] text-muted-foreground">
          Not checked:{' '}
          {found.authorized.length === 1
            ? 'a run authorization starts'
            : 'run authorizations start'}{' '}
          {found.authorized.map((t, k) => (
            <span key={t.id}>
              {k > 0 && ', '}
              <Link href={`${base}/task/${t.id}`}>“{t.title}”</Link>
            </span>
          ))}{' '}
          when{' '}
          {found.authorized.length === 1 ? 'its dependencies clear' : 'their dependencies clear'}.
        </p>
      )}
      {found && (
        <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-4 py-2 text-[13px] text-muted-foreground">
          {found.graphPartial && (
            <span>
              Partial ranking: some dependency chains are longer or wider than one read follows.
            </span>
          )}
          {scan && !scan.complete && (
            <span>
              Partial ranking: {n(scan.judged)} of {n(scan.candidates)} task and employee pairs
              judged so far.
            </span>
          )}
          {scan?.restarted && (
            <span>
              The tasks or employees changed since the last page, so this is a fresh scan.
            </span>
          )}
          {scan?.cursor && <Link href={findBlockersHref(here, scan.cursor)}>Check more tasks</Link>}
          <Link href={findBlockersHref(here)}>Find again</Link>
        </p>
      )}
    </Section>
  );
}
