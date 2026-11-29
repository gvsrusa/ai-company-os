import Link from 'next/link';
import type React from 'react';
import type { z } from 'zod';
import type { BlockerImpact, BlockerImpactItem } from '@aicos/contracts';
import { Section, StatusBadge } from '@/components/bits';
import { personLabel, type People } from '@/components/person';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Item = z.infer<typeof BlockerImpactItem>;
type Ref = Item['downstream'][number];

const n = (v: number) => v.toLocaleString('en-US');
const plural = (c: number, one: string, many = `${one}s`) => `${n(c)} ${c === 1 ? one : many}`;
const quiet = 'text-foreground no-underline hover:underline focus-visible:underline';

/** A count that opens to the records it counts (each a link), or a plain zero. */
export function Counted({
  count,
  one,
  many,
  partial,
  listed,
  label,
}: {
  count: number;
  one: string;
  many?: string;
  partial?: boolean;
  listed: { id: string; name: string; href: string }[];
  label: string;
}) {
  if (count === 0) return <span className="text-muted-foreground tabular-nums">None</span>;
  const text = `${partial ? 'At least ' : ''}${plural(count, one, many)}`;
  return (
    <details className="group">
      <summary className="cursor-pointer whitespace-nowrap tabular-nums">
        {text}
        <span className="sr-only">: {label}</span>
      </summary>
      <ul className="m-0 mt-1 grid list-none p-0 text-[13px]">
        {listed.map((x) => (
          <li key={x.id}>
            <Link className={`inline-flex min-h-6 items-center ${quiet}`} href={x.href}>
              {x.name}
            </Link>
          </li>
        ))}
        {listed.length < count && (
          <li className="text-muted-foreground">and {n(count - listed.length)} more</li>
        )}
      </ul>
    </details>
  );
}

/**
 * Portfolio → "What's holding work up" (WORK-001): open tasks others wait on and open
 * capability requests, ranked by the distinct work they hold up across the company's projects.
 */
export function HoldingUp({
  tenantId,
  impact,
  people,
  action,
}: {
  tenantId: string;
  impact: z.infer<typeof BlockerImpact>;
  people: People;
  /** ADR-0165: the "Find runnable blockers" link. */
  action?: React.ReactNode;
}) {
  const base = `/t/${tenantId}`;
  const tasks = (l: Ref[]) =>
    l.map((t) => ({ id: t.id, name: t.title, href: `${base}/task/${t.id}` }));
  const owner = (i: Item) =>
    i.owner.type === 'user' ? (
      personLabel(i.owner.userId, people)
    ) : (
      <Link className={quiet} href={`${base}/p/${i.owner.projectId}`}>
        {i.owner.projectName} team
      </Link>
    );
  return (
    <Section
      id="holding-h"
      title="What’s holding work up"
      count={impact.items.length}
      action={action}
    >
      {impact.items.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">
          Nothing is holding work up: no open task waits on another task or on a capability request.
        </p>
      ) : (
        <>
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            Open tasks other tasks depend on, and open capability requests tasks wait for. Held up
            counts every waiting task once, however many dependency paths lead to it. Only blocker
            left: tasks that can move as soon as this one is done.
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Blocker</TableHead>
                <TableHead className="max-sm:hidden">Next step</TableHead>
                <TableHead className="max-sm:pr-4">Holds up</TableHead>
                <TableHead className="max-sm:hidden">Projects</TableHead>
                <TableHead className="pr-4 max-sm:hidden">Only blocker left</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {impact.items.map((i) => {
                const b = i.blocker;
                const key = b.kind === 'task' ? b.task.id : b.request.id;
                const title = b.kind === 'task' ? b.task.title : b.request.title;
                return (
                  <TableRow key={key} className="align-top">
                    <TableCell className="pl-4 whitespace-normal">
                      <Link
                        className={`font-semibold ${quiet}`}
                        href={b.kind === 'task' ? `${base}/task/${key}` : `${base}/cr/${key}`}
                      >
                        {title}
                      </Link>
                      <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
                        {b.kind === 'task' ? (
                          <>
                            Task in {b.task.projectName}
                            <StatusBadge status={b.task.state} />
                          </>
                        ) : (
                          <>
                            Capability request to {b.request.providerProjectName}
                            <StatusBadge status={b.request.state} />
                          </>
                        )}
                      </span>
                      <span className="mt-1 block text-[13px] text-muted-foreground sm:hidden">
                        {i.nextAction} Owner: {owner(i)}.
                        {i.soleBlockerTasks > 0 &&
                          ` Only blocker left for ${plural(i.soleBlockerTasks, 'task')}.`}
                      </span>
                    </TableCell>
                    <TableCell className="max-w-72 whitespace-normal max-sm:hidden">
                      {i.nextAction}
                      <span className="block text-[13px] text-muted-foreground">
                        Owner: {owner(i)}
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:pr-4">
                      <Counted
                        count={i.downstreamTasks}
                        one="task"
                        partial={i.partial}
                        listed={tasks(i.downstream)}
                        label={`work held up by ${title}`}
                      />
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      <Counted
                        count={i.projects.length}
                        one="project"
                        partial={i.partial}
                        listed={i.projects.map((x) => ({
                          id: x.id,
                          name: x.name,
                          href: `${base}/p/${x.id}`,
                        }))}
                        label={`projects held up by ${title}`}
                      />
                    </TableCell>
                    <TableCell className="pr-4 max-sm:hidden">
                      <Counted
                        count={i.soleBlockerTasks}
                        one="task"
                        listed={tasks(i.soleBlocker)}
                        label={`tasks only ${title} still blocks`}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
          {impact.partial && (
            <p className="m-0 border-t px-4 py-2 text-muted-foreground">
              Some dependency chains are longer or wider than one read follows; counts marked “at
              least” are lower bounds.
            </p>
          )}
        </>
      )}
    </Section>
  );
}
