import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { CodingSetup, CodingSetupStep } from '@aicos/contracts';
import { ago, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { Button, buttonVariants } from '@/components/ui/button';
import { BaselineCheckPanel } from '@/components/baseline-check';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { continueFromSetupAction, retryFromSetupAction } from '@/app/setup-recovery-actions';
import { actionHref, continueSummary, subjectHref } from '@/components/setup-actions';

type Setup = z.infer<typeof CodingSetup>;
type Step = z.infer<typeof CodingSetupStep>;

const STATE_TEXT: Record<Step['state'], string> = {
  done: 'Done',
  todo: 'To do',
  waiting: 'Waiting',
  not_applicable: 'Not needed',
};

const BASIS_TEXT: Record<NonNullable<Setup['repositoryBasis']>['source'], string> = {
  requested: 'the task you chose to check',
  next_task: 'the project’s Next task',
  pair: 'the task the checklist found to run',
  ready_task: 'the ready task offered',
  run: 'the task of the coding run followed here',
  project: '',
};

/**
 * "Set up coding" (RUN-013) and the first deliverable (ADR-0094): the prerequisites of the
 * project's first coding run, then its result, its review and the first accepted deliverable,
 * each as the records show it now, so the checklist picks up wherever the project is. Open until
 * a person has accepted a deliverable of the project (activation); after that it folds away under
 * a one-line summary. A succeeded run alone never folds it.
 */
export function CodingSetupPanel({
  base,
  tenantId,
  setup,
  createTask,
}: {
  base: string;
  tenantId: string;
  setup: Setup;
  /** The project's own "new task" form, used for the create-a-task step. */
  createTask: ReactNode;
}) {
  const done = setup.steps.filter((s) => s.state === 'done' || s.state === 'not_applicable');
  const next = setup.steps.find((s) => s.state === 'todo');
  const list = (
    <ol className="m-0 list-none divide-y p-0">
      {setup.steps.map((s, i) => {
        const a = s.nextAction;
        const href = s.subject && subjectHref(base, setup.companyId, s.subject);
        return (
          <li
            key={s.key}
            className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2"
            aria-current={s === next ? 'step' : undefined}
          >
            <span
              className="w-6 shrink-0 text-right whitespace-nowrap text-muted-foreground tabular-nums"
              aria-hidden="true"
            >
              {i + 1}.
            </span>
            <span className="min-w-52 flex-1">
              <strong className="font-medium">{s.title}</strong>
              <span className="block text-muted-foreground">
                {s.evidence}
                {s.observedAt && (
                  <>
                    {' '}
                    <time dateTime={s.observedAt} title={when(s.observedAt)}>
                      ({ago(s.observedAt)})
                    </time>
                  </>
                )}
                {s.state === 'done' && href && (
                  <>
                    {' '}
                    <Link href={href}>
                      View<span className="sr-only">: {s.title}</span>
                    </Link>
                  </>
                )}
                {s.links.map((l) => {
                  const to = subjectHref(base, setup.companyId, l.subject);
                  return to ? (
                    <span key={`${l.subject.type}:${l.subject.id}`}>
                      {', '}
                      <Link href={to}>{l.label}</Link>
                    </span>
                  ) : null;
                })}
              </span>
              {/* ADR-0175: the failed attempt's final test and the files a new run can keep. */}
              {s.recovery?.continueFrom && (
                <span className="mt-0.5 block text-[13px] break-words">
                  {continueSummary(s.recovery.continueFrom)}
                </span>
              )}
            </span>
            <StatusBadge
              status={s.state === 'done' ? 'done' : s.state}
              text={STATE_TEXT[s.state]}
            />
            {a &&
              (a.permitted ? (
                a.kind === 'create_task' ? (
                  createTask
                ) : a.kind === 'retry_task' &&
                  s.recovery?.kind === 'move_to_ready' &&
                  a.target.startFrom &&
                  a.target.agentId ? (
                  // ADR-0175: the same move, then the run preview on this attempt's files.
                  <FormOverlay
                    trigger={a.label}
                    variant="default"
                    size="sm"
                    title="Continue from this attempt"
                    description={`“${s.recovery.taskTitle}” returns to Ready, then its run preview opens with this attempt’s ${s.recovery.continueFrom?.files ?? 0} recorded files. Nothing starts until you confirm the run there.`}
                  >
                    <ActionForm
                      id={`setup-continue-${s.recovery.taskId}`}
                      action={continueFromSetupAction.bind(null, tenantId, setup.projectId, {
                        taskId: s.recovery.taskId,
                        version: s.recovery.taskVersion,
                        agentId: a.target.agentId,
                        repositoryId: a.target.repositoryId ?? null,
                        startFrom: a.target.startFrom,
                      })}
                      submit="Move to Ready and open the preview"
                      pending="Saving…"
                      fields={[
                        { kind: 'hidden', name: 'to', value: 'ready' },
                        {
                          kind: 'textarea',
                          name: 'reason',
                          label: 'Reason',
                          help: 'Recorded in the task history.',
                          required: true,
                          maxLength: 2000,
                        },
                      ]}
                    />
                  </FormOverlay>
                ) : a.kind === 'retry_task' && s.recovery?.kind === 'move_to_ready' ? (
                  // ADR-0133: the task page's Retry, in place, with the same confirmation.
                  <FormOverlay
                    trigger={a.label}
                    variant="default"
                    size="sm"
                    title="Move task to Ready"
                    description={`“${s.recovery.taskTitle}” returns to Ready so a new run can start. The failed run stays in its history.`}
                  >
                    <ActionForm
                      id={`setup-retry-${s.recovery.taskId}`}
                      action={retryFromSetupAction.bind(
                        null,
                        tenantId,
                        setup.projectId,
                        s.recovery.taskId,
                        s.recovery.taskVersion,
                      )}
                      submit="Move to Ready"
                      pending="Saving…"
                      fields={[
                        { kind: 'hidden', name: 'to', value: 'ready' },
                        {
                          kind: 'textarea',
                          name: 'reason',
                          label: 'Reason',
                          help: 'Recorded in the task history.',
                          required: true,
                          maxLength: 2000,
                        },
                      ]}
                    />
                  </FormOverlay>
                ) : (
                  <Link
                    data-slot="button"
                    className={buttonVariants({
                      // Console (ADR-0212): the page head keeps the one amber action.
                      variant: 'outline',
                      size: 'sm',
                    })}
                    href={actionHref(base, setup.companyId, a)}
                  >
                    {a.label}
                  </Link>
                )
              ) : (
                <span className="basis-full text-[13px] text-muted-foreground sm:basis-auto">
                  {a.label}
                </span>
              ))}
          </li>
        );
      })}
    </ol>
  );

  // ADR-0098: when no pair could start, or the search stopped at its bound, the founder may
  // check another ready task; the checklist then judges that task with each employee.
  const pairing = setup.pairing;
  // ADR-0114: which task (and so which repository) steps 1–4 were judged on.
  const basis = setup.repositoryBasis;
  // ADR-0187: the project's Next task, followed before a delivery attempt unless the founder
  // looks for other work (`setupScan=all`, kept across pages).
  const chosen = setup.nextTask;
  const otherWork = chosen?.notFollowed === 'other_work';
  // ADR-0106: an incomplete scan continues from where it stopped, never from the first pair.
  const more =
    pairing?.cursor &&
    `${base}/p/${setup.projectId}?${new URLSearchParams({
      tab: 'tasks',
      ...(pairing.requestedTaskId ? { setupTask: pairing.requestedTaskId } : {}),
      ...(otherWork ? { setupScan: 'all' } : {}),
      setupCursor: pairing.cursor,
    }).toString()}#setup-h`;
  const chooser = pairing &&
    (pairing.outcome === 'blocked' || pairing.requestedTaskId || otherWork) &&
    (pairing.alternatives.length > 0 ||
      pairing.requestedTaskId ||
      more ||
      chosen?.followed ||
      otherWork) && (
      <form
        method="get"
        action={`${base}/p/${setup.projectId}#setup-h`}
        aria-label="Check another task"
        className="flex flex-wrap items-end gap-3 border-t px-4 py-3"
      >
        <input type="hidden" name="tab" value="tasks" />
        {more && (
          <p className="m-0 flex basis-full flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-muted-foreground tabular-nums">
              {pairing.judged ?? pairing.evaluated} of {pairing.candidates} pairs judged
              {pairing.checked !== undefined && ` (${pairing.checked} checked)`}; none can start
              yet.
            </span>
            <Link
              data-slot="button"
              className={buttonVariants({ variant: 'default', size: 'sm' })}
              href={more}
            >
              Check more pairs
            </Link>
          </p>
        )}
        {pairing.alternatives.length > 0 && (
          <>
            <div className="field min-w-44 flex-1 sm:max-w-80">
              <label htmlFor="setup-task">
                {pairing.complete ? 'Check another ready task' : 'Not every task was checked'}
              </label>
              <select id="setup-task" name="setupTask" defaultValue="" required>
                <option value="" disabled>
                  Choose a ready task
                </option>
                {pairing.alternatives.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </div>
            <Button type="submit" variant="outline" size="lg">
              Check this task
            </Button>
          </>
        )}
        {pairing.requestedTaskId && (
          <Link className="self-center" href={`${base}/p/${setup.projectId}?tab=tasks#setup-h`}>
            {chosen ? 'Back to the Next task' : 'Find a pair that can start'}
          </Link>
        )}
        {chosen?.followed && pairing.outcome === 'blocked' && (
          <Link
            className="self-center"
            href={`${base}/p/${setup.projectId}?tab=tasks&setupScan=all#setup-h`}
          >
            Look for other work
          </Link>
        )}
        {otherWork && (
          <Link className="self-center" href={`${base}/p/${setup.projectId}?tab=tasks#setup-h`}>
            Back to the Next task, “{chosen.title}”
          </Link>
        )}
      </form>
    );

  if (setup.activation) {
    const a = setup.activation;
    return (
      <details className="group mb-5 border-l-2 border-border-strong">
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 px-4 py-2 [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 group-open:rotate-90" />
          <span className="text-sm font-medium">First deliverable accepted</span>
          <span className="text-muted-foreground">
            <time dateTime={a.acceptedAt} title={when(a.acceptedAt)}>
              {ago(a.acceptedAt)}
            </time>
          </span>
        </summary>
        <p className="m-0 border-t px-4 py-2">
          <Link href={`${base}/task/${a.taskId}`}>Open “{a.taskTitle}”</Link>
          {a.runId && (
            <>
              {', '}
              <Link href={`${base}/run/${a.runId}`}>Open the accepted run</Link>
            </>
          )}
        </p>
        <div className="border-t">{list}</div>
      </details>
    );
  }
  // After the first coding run, what is left is its result and its review. ADR-0108: unless every
  // attempt was cancelled; the checklist then looks for the next task to run again.
  const delivering =
    !setup.rescanning &&
    (setup.firstSuccessfulRun !== null ||
      setup.steps.some((s) => s.key === 'run_preview' && s.subject?.type === 'run'));
  return (
    <Section
      id="setup-h"
      title={delivering ? 'First deliverable' : 'Set up coding'}
      className="mb-5"
      action={
        <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
          {setup.ready && !delivering
            ? setup.rescanning
              ? 'Ready for the next coding run'
              : 'Ready for the first coding run'
            : `${done.length} of ${setup.steps.length} done`}
        </p>
      }
    >
      <p className="m-0 border-b px-4 py-3 text-muted-foreground">
        {delivering
          ? 'From the first coding run to a deliverable a person accepts. A run that succeeded or a pull request that opened is not accepted work until someone reviews it.'
          : setup.rescanning
            ? 'Every task with a coding run so far was cancelled, and nothing has been accepted yet. Those runs stay in the history; the checklist looks again for a task and AI employee that can start.'
            : 'What this project needs before an AI employee can change its code, and then until its first deliverable is accepted. Each step is read from the records as they are now.'}
      </p>
      {basis?.taskId && basis.source !== 'project' && (
        <p className="m-0 border-b px-4 py-2 text-[13px] text-muted-foreground">
          The repository steps follow{' '}
          <Link href={`${base}/task/${basis.taskId}`}>“{basis.taskTitle}”</Link>,{' '}
          {BASIS_TEXT[basis.source]}, and its own repository.
        </p>
      )}
      {list}
      {/* ADR-0118: the selected pair's repository tests, before any model call. */}
      {!delivering && pairing?.repositoryId && (
        <BaselineCheckPanel
          tenantId={tenantId}
          projectId={setup.projectId}
          taskId={pairing.taskId}
          agentId={pairing.agentId}
        />
      )}
      {chooser}
    </Section>
  );
}
