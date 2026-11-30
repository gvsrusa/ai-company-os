import Link from 'next/link';
import type { z } from 'zod';
import type { ProjectNextTask } from '@aicos/contracts';
import { ago, usd } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { buttonVariants } from '@/components/ui/button';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import { actionHref, taskHref } from '@/components/setup-actions';
import { setNextTaskAction } from '@/app/next-task-actions';

type Next = z.infer<typeof ProjectNextTask>;

type Limits = NonNullable<
  NonNullable<NonNullable<Next['readiness']>['employee']>['match']
>['limits'];
const minutes = (s: number) =>
  s % 60 === 0 ? `${s / 60} ${s === 60 ? 'minute' : 'minutes'}` : `${s} seconds`;
/** ADR-0191: the limits the ordinary run preview gives the run, as the start dialog names them. */
const stopsAt = (l: Limits) =>
  `${l.maxSteps} model steps, ${l.maxToolCalls} tool calls, ${l.maxTotalTokens.toLocaleString('en-US')} tokens, ${minutes(l.maxDurationSeconds)}${l.maxCostMicros !== null ? `, ${usd(l.maxCostMicros)}` : ''}`;

const CLEARED: Record<NonNullable<Next['clearedBy']>, string> = {
  accepted: 'The last one was accepted, which cleared it.',
  cancelled: 'The last one was cancelled, which cleared it.',
};

/**
 * ADR-0182: the project's Next task, above the active list. The chosen task with what it needs
 * now (the employee who can start it, or its first blocker and the control that resolves it, or
 * the run authorization that starts it), linking to the task's existing run preview. Choosing
 * or clearing is a compare-and-set on the version this page was rendered with; it changes no
 * task and starts nothing.
 */
export function NextTaskSection({
  base,
  tenantId,
  next,
  options,
  otherWorkHref,
}: {
  base: string;
  tenantId: string;
  next: Next;
  /** Open tasks on this page of the Active list, to choose from. */
  options: { id: string; title: string }[];
  /** ADR-0187: where to look for other work when the chosen task is blocked. */
  otherWorkHref: string;
}) {
  const r = next.readiness;
  const t = next.task;
  // ADR-0187: a partial check continues from where it stopped ("Check more employees").
  const more =
    r?.cursor &&
    `${base}/p/${next.projectId}?${new URLSearchParams({
      tab: 'tasks',
      nextCursor: r.cursor,
    }).toString()}#next-task-h`;
  const scanNotes = r && (
    <>
      {r.restarted && (
        <p className="m-0 text-[13px] text-muted-foreground">
          The choice, its employees or the execution policy changed since the last page, so this is
          a fresh check.
        </p>
      )}
      {r.recovered && r.recovered.length > 0 && (
        <p className="m-0 text-[13px] text-muted-foreground">
          {r.recovered.map((a) => a.name).join(', ')} can run again, so the check went back to{' '}
          {r.recovered.length === 1 ? 'them' : 'each of them'}.
        </p>
      )}
    </>
  );
  const continueAndOther = (
    <>
      {more && (
        <Link
          data-slot="button"
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
          href={more}
        >
          Check more employees
        </Link>
      )}
      <Link href={otherWorkHref}>Look for other work</Link>
    </>
  );
  // ADR-0191: the repository-free employee check, asked for from this panel or from Home.
  const emp = r?.kind === 'not_coding' ? r.employee : null;
  const findHref = `${base}/p/${next.projectId}?${new URLSearchParams({
    tab: 'tasks',
    nextFind: 'employee',
  }).toString()}#next-task-h`;
  const choices = options.filter((o) => o.id !== t?.id);
  const chooser = next.choosePermitted && choices.length > 0 && (
    <FormOverlay
      kind="dialog"
      trigger={t ? 'Change' : 'Choose the next task'}
      variant="outline"
      title={t ? 'Change the next task' : 'Choose the next task'}
      description="The task the project does next. Choosing it changes nothing on the task and starts nothing; its run preview still checks everything."
    >
      <ActionForm
        id="next-task"
        action={setNextTaskAction.bind(null, tenantId, next.projectId, next.version)}
        submit="Save"
        pending="Saving…"
        fields={[
          {
            kind: 'select',
            name: 'taskId',
            label: 'Next task',
            options: choices.map((o) => ({ value: o.id, label: o.title })),
          },
        ]}
      />
    </FormOverlay>
  );
  return (
    <Section
      id="next-task-h"
      title="Next task"
      action={
        <span className="flex flex-wrap items-center gap-2">
          {chooser}
          {t && next.choosePermitted && (
            <ActionForm
              id="next-task-clear"
              action={setNextTaskAction.bind(null, tenantId, next.projectId, next.version)}
              submit="Clear"
              pending="Clearing…"
              secondary
              compact
              fields={[{ kind: 'hidden', name: 'taskId', value: '' }]}
            />
          )}
        </span>
      }
    >
      {!t ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          No next task is chosen. {next.clearedBy ? `${CLEARED[next.clearedBy]} ` : ''}
          {next.choosePermitted
            ? choices.length > 0
              ? 'Choose the one task this project should do next, so everyone resumes from the same place.'
              : 'Create or reopen a task to choose one.'
            : `${next.chooseLabel}.`}
        </p>
      ) : (
        <div className="grid gap-2 px-4 py-3">
          <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Link
              className="font-medium text-foreground no-underline hover:underline focus-visible:underline"
              href={`${base}/task/${t.id}`}
            >
              {t.title}
            </Link>
            <StatusBadge status={t.state} />
          </p>
          {scanNotes}
          {r?.kind === 'runnable' && r.match && (
            <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
              <span>
                <strong className="font-semibold">{r.match.agent.name}</strong> can start it in{' '}
                <span className="font-mono text-[13px]">{r.match.repository.name}</span>
                {r.match.workerPool
                  ? ` on the private worker pool ${r.match.workerPool.name}.`
                  : ' on the platform worker.'}
              </span>
              {r.match.startPermitted ? (
                <Link
                  data-slot="button"
                  className={buttonVariants({ variant: 'default', size: 'sm' })}
                  href={taskHref(base, {
                    type: 'task',
                    id: t.id,
                    agentId: r.match.agent.id,
                    repositoryId: r.match.repository.id,
                  })}
                >
                  {r.match.startLabel}
                </Link>
              ) : (
                <span className="text-[13px] text-muted-foreground">{r.match.startLabel}.</span>
              )}
            </p>
          )}
          {r?.kind === 'blocked' && r.best && (
            <>
              <p className="m-0">
                Not yet: closest is <strong className="font-semibold">{r.best.agent.name}</strong>
                {r.complete ? '' : ` (judged ${r.judged} of ${r.candidates} employees)`}.
              </p>
              {r.best.blockers.length > 0 ? (
                <ul className="m-0 pl-5 text-muted-foreground">
                  {r.best.blockers.map((b) => (
                    <li key={b.code}>{b.message}</li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 text-muted-foreground">
                  A run of {r.best.agent.name} would not have workspace_write.
                </p>
              )}
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
                {r.best.remedy &&
                  (r.best.remedy.permitted ? (
                    <Link
                      data-slot="button"
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                      href={actionHref(base, next.companyId, r.best.remedy)}
                    >
                      {r.best.remedy.label}
                    </Link>
                  ) : (
                    <span className="text-[13px] text-muted-foreground">
                      {r.best.remedy.label}.
                    </span>
                  ))}
                {continueAndOther}
                <Link href={taskHref(base, { type: 'task', id: t.id, agentId: r.best.agent.id })}>
                  Open {r.best.agent.name}’s run preview
                </Link>
              </p>
            </>
          )}
          {r?.kind === 'blocked' && !r.best && (
            <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-muted-foreground">
              <span>No employee could be judged for it within the preview bound.</span>
              {continueAndOther}
              <Link href={`${base}/task/${t.id}`}>Open the task</Link>
            </p>
          )}
          {r?.kind === 'authorized' && (
            <p className="m-0 text-muted-foreground">
              A run authorization starts it when its dependencies clear; choosing it changed nothing
              about that. <Link href={`${base}/task/${t.id}`}>Open the task</Link>
            </p>
          )}
          {r?.kind === 'not_coding' && !emp?.searched && (
            <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="text-muted-foreground">
                It names no repository, so the coding checklist does not apply; an AI employee can
                still run it.
              </span>
              {emp ? (
                <Link
                  data-slot="button"
                  className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  href={findHref}
                >
                  {emp.findLabel}
                </Link>
              ) : (
                <Link href={`${base}/task/${t.id}`}>Open the task</Link>
              )}
            </p>
          )}
          {emp?.searched && emp.match && (
            <>
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
                <span>
                  <strong className="font-semibold">{emp.match.agent.name}</strong> can start it
                  without a repository
                  {emp.match.workerPool
                    ? ` on the private worker pool ${emp.match.workerPool.name}.`
                    : ' on the platform worker.'}
                </span>
                {emp.match.startPermitted ? (
                  <Link
                    data-slot="button"
                    className={buttonVariants({ variant: 'default', size: 'sm' })}
                    href={taskHref(base, { type: 'task', id: t.id, agentId: emp.match.agent.id })}
                  >
                    {emp.match.startLabel}
                  </Link>
                ) : (
                  <span className="text-[13px] text-muted-foreground">{emp.match.startLabel}.</span>
                )}
              </p>
              <dl className="m-0 grid gap-x-3 gap-y-0.5 text-[13px] sm:grid-cols-[max-content_1fr]">
                <dt className="text-muted-foreground">Tools</dt>
                <dd className="m-0 break-words font-mono">
                  {emp.match.effectiveTools.join(', ') || 'none'}
                </dd>
                <dt className="text-muted-foreground">Model routes</dt>
                <dd className="m-0 break-words font-mono">{emp.match.modelRoutes.join(', ')}</dd>
                <dt className="text-muted-foreground">Stops at</dt>
                <dd className="m-0">{stopsAt(emp.match.limits)}</dd>
              </dl>
              <p className="m-0 text-[13px] text-muted-foreground">
                Nothing has started. The run preview checks everything again before you start it.
              </p>
            </>
          )}
          {emp?.searched && !emp.match && emp.best && (
            <>
              <p className="m-0">
                Not yet: closest is <strong className="font-semibold">{emp.best.agent.name}</strong>
                {r?.complete ? '' : ` (judged ${r?.judged} of ${r?.candidates} employees)`}.
              </p>
              <ul className="m-0 pl-5 text-muted-foreground">
                {emp.best.blockers.map((b) => (
                  <li key={b.code}>{b.message}</li>
                ))}
              </ul>
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2">
                {emp.best.remedy &&
                  (emp.best.remedy.permitted ? (
                    <Link
                      data-slot="button"
                      className={buttonVariants({ variant: 'outline', size: 'sm' })}
                      href={actionHref(base, next.companyId, emp.best.remedy)}
                    >
                      {emp.best.remedy.label}
                    </Link>
                  ) : (
                    <span className="text-[13px] text-muted-foreground">
                      {emp.best.remedy.label}.
                    </span>
                  ))}
                {more && (
                  <Link
                    data-slot="button"
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    href={more}
                  >
                    Check more employees
                  </Link>
                )}
                <Link href={taskHref(base, { type: 'task', id: t.id, agentId: emp.best.agent.id })}>
                  Open {emp.best.agent.name}’s run preview
                </Link>
              </p>
            </>
          )}
          {emp?.searched && !emp.match && !emp.best && (
            <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-2 text-muted-foreground">
              {r?.candidates === 0 ? (
                <>
                  <span>No active AI employee in this company has a model route.</span>
                  <Link href={`${base}/c/${next.companyId}/agents#agents-h`}>
                    Open AI employees
                  </Link>
                </>
              ) : (
                <>
                  <span>No employee could be judged for it within the preview bound.</span>
                  {more && <Link href={more}>Check more employees</Link>}
                </>
              )}
            </p>
          )}
          {r?.kind === 'repository_outside_project' && (
            <p className="m-0 text-muted-foreground">
              It names a repository owned by another project, so neither this project’s coding
              checklist nor a run without a repository applies. Choose one of this project’s
              repositories for it, or none. <Link href={`${base}/task/${t.id}`}>Open the task</Link>
            </p>
          )}
          {r?.kind === 'no_coding_employee' && (
            <p className="m-0 text-muted-foreground">
              No active AI employee in this company has workspace_write and a model route.{' '}
              <Link href={`${base}/c/${next.companyId}/agents#agents-h`}>Open AI employees</Link>
            </p>
          )}
          {next.updatedBy && next.updatedAt && (
            <p className="m-0 text-[13px] text-muted-foreground">
              Chosen by {next.updatedBy.name} {ago(next.updatedAt)}.
            </p>
          )}
        </div>
      )}
    </Section>
  );
}
