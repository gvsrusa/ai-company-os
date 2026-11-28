import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { CodingSetup, CodingSetupStep, CodingSetupSubject } from '@aicos/contracts';
import { ago, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { buttonVariants } from '@/components/ui/button';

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
    case 'start_run':
      return `${base}/task/${a.target.id}`;
    case 'create_task':
      return `${base}/p/${a.target.id}`;
  }
}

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
    case 'project':
      return null;
  }
}

/**
 * "Set up coding" (RUN-013): the prerequisites of the project's first coding run, each as the
 * records show it now, so the checklist picks up wherever the project is. Open until a coding run
 * has succeeded; after that it folds away under a one-line summary.
 */
export function CodingSetupPanel({
  base,
  setup,
  createTask,
}: {
  base: string;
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

  if (setup.firstSuccessfulRun) {
    const r = setup.firstSuccessfulRun;
    return (
      <details className="group mb-5 rounded-lg border">
        <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 px-4 py-2 [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 group-open:rotate-90" />
          <span className="text-sm font-semibold">Coding is set up</span>
          <span className="text-muted-foreground">
            First coding run succeeded{' '}
            <time dateTime={r.endedAt} title={when(r.endedAt)}>
              {ago(r.endedAt)}
            </time>
          </span>
        </summary>
        <p className="m-0 border-t px-4 py-2">
          <Link href={`${base}/run/${r.id}`}>Open the first coding run</Link>
        </p>
        <div className="border-t">{list}</div>
      </details>
    );
  }
  return (
    <Section
      id="setup-h"
      title="Set up coding"
      className="mb-5"
      action={
        <p className="m-0 text-[13px] text-muted-foreground tabular-nums">
          {setup.ready
            ? 'Ready for the first coding run'
            : `${done.length} of ${setup.steps.length} done`}
        </p>
      }
    >
      <p className="m-0 border-b px-4 py-3 text-muted-foreground">
        What this project needs before an AI employee can change its code. Each step is read from
        the records as they are now.
      </p>
      {list}
    </Section>
  );
}
