import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { CodingSetup, CodingSetupStep, CodingSetupSubject } from '@aicos/contracts';
import { ago, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { Button, buttonVariants } from '@/components/ui/button';
import { BaselineCheckPanel } from '@/components/baseline-check';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { retryFromSetupAction } from '@/app/setup-recovery-actions';

type Setup = z.infer<typeof CodingSetup>;
type Step = z.infer<typeof CodingSetupStep>;
type Subject = z.infer<typeof CodingSetupSubject>;

const STATE_TEXT: Record<Step['state'], string> = {
  done: 'Done',
  todo: 'To do',
  waiting: 'Waiting',
  not_applicable: 'Not needed',
};

/** Where each next action is taken: the existing page and form for it. */
function actionHref(base: string, companyId: string, a: NonNullable<Step['nextAction']>) {
  const c = `${base}/c/${companyId}`;
  switch (a.kind) {
    case 'register_application':
      return `${c}/portfolio`;
    case 'register_repository':
      return `${base}/a/${a.target.id}?tab=repositories#repos-h`;
    case 'verify_repository':
      return `${base}/a/${a.target.applicationId ?? ''}?tab=repositories#repos-h`;
    case 'connect_github':
      return `${c}/integrations#conns-h`;
    case 'configure_employee':
      return `${c}/agents#agents-h`;
    case 'edit_policy':
      return `${c}/agents#policy-h`;
    case 'prepare_task':
      return `${base}/task/${a.target.id}`;
    case 'retry_task':
      // ADR-0133: without the in-place form (an older answer), the task page's own Retry.
      return `${base}/task/${a.target.id}#decide-h`;
    case 'start_run':
      // ADR-0098: the start form opens on the employee the preview passed for; it rechecks.
      // ADR-0114: and on the repository the checklist judged; a changed one is refused.
      return taskHref(base, a.target);
    case 'raise_spend_limit':
      return `${base}/p/${a.target.id}?tab=activity#spend-limit-h`;
    case 'create_task':
      return `${base}/p/${a.target.id}`;
    case 'inspect_run':
      return `${base}/run/${a.target.id}`;
    case 'review_task':
      return `${base}/task/${a.target.id}#decide-h`;
    case 'reassign_reviewer':
      return `${base}/task/${a.target.id}#reviewer`;
    case 'choose_task':
      // ADR-0108: the next task the resumed scan can start, or the project's tasks to choose from.
      return a.target.type === 'task'
        ? taskHref(base, a.target)
        : `${base}/p/${a.target.id}?tab=tasks#tasks-h`;
  }
}

/** A task to start, with the employee and repository the checklist judged it on. */
function taskHref(base: string, t: Subject) {
  const q = new URLSearchParams({
    ...(t.agentId ? { agent: t.agentId } : {}),
    ...(t.repositoryId ? { repo: t.repositoryId } : {}),
  }).toString();
  return `${base}/task/${t.id}${q ? `?${q}` : ''}`;
}

const BASIS_TEXT: Record<NonNullable<Setup['repositoryBasis']>['source'], string> = {
  requested: 'the task you chose to check',
  pair: 'the task the checklist found to run',
  ready_task: 'the ready task offered',
  run: 'the task of the coding run followed here',
  project: '',
};

/** The record a done step was judged on. */
function subjectHref(base: string, companyId: string, s: Subject): string | null {
  switch (s.type) {
    case 'application':
      return `${base}/a/${s.id}`;
    case 'repository':
      return s.applicationId ? `${base}/a/${s.applicationId}?tab=repositories` : null;
    case 'connection':
      return `${base}/c/${companyId}/integrations`;
    case 'agent':
      return `${base}/c/${companyId}/agents`;
    case 'company':
      return `${base}/c/${companyId}/agents#policy-h`;
    case 'task':
      return `${base}/task/${s.id}`;
    case 'run':
      return `${base}/run/${s.id}`;
    case 'task_evidence':
      return `${base}/task/${s.id}?tab=evidence#evidence-h`;
    case 'pull_request':
      return s.taskId ? `${base}/task/${s.taskId}?tab=evidence#pr-${s.id}` : null;
    case 'project':
      return null;
  }
}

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
            <span className="w-5 shrink-0 text-muted-foreground tabular-nums" aria-hidden="true">
              {i + 1}.
            </span>
            <span className="min-w-52 flex-1">
              <strong className="font-semibold">{s.title}</strong>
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
                      {' · '}
                      <Link href={to}>{l.label}</Link>
                    </span>
                  ) : null;
                })}
              </span>
            </span>
            <StatusBadge
              status={s.state === 'done' ? 'done' : s.state}
              text={STATE_TEXT[s.state]}
            />
            {a &&
              (a.permitted ? (
                a.kind === 'create_task' ? (
                  createTask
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
                      variant: s === next || a.kind === 'start_run' ? 'default' : 'outline',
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
  // ADR-0106: an incomplete scan continues from where it stopped, never from the first pair.
  const more =
    pairing?.cursor &&
    `${base}/p/${setup.projectId}?${new URLSearchParams({
      tab: 'tasks',
      ...(pairing.requestedTaskId ? { setupTask: pairing.requestedTaskId } : {}),
      setupCursor: pairing.cursor,
    }).toString()}#setup-h`;
  const chooser = pairing &&
    (pairing.outcome === 'blocked' || pairing.requestedTaskId) &&
    (pairing.alternatives.length > 0 || pairing.requestedTaskId || more) && (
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
            Find a pair that can start
          </Link>
        )}
      </form>
    );

  if (setup.activation) {
    const a = setup.activation;
    return (
      <details className="group mb-5 rounded-lg border">
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 px-4 py-2 [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 group-open:rotate-90" />
          <span className="text-sm font-semibold">First deliverable accepted</span>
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
              {' · '}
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
