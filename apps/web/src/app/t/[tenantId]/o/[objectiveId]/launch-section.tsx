import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import {
  AgentList,
  ApplicationDetail,
  ApplicationPage,
  BaselineCheckSelection,
  PlanDraftLaunchView,
  RunPreview,
} from '@aicos/contracts';
import type { z } from 'zod';
import { Mono, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm, type FieldSpec } from '@/components/action-form';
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
import { launchPlanAction } from './plan-actions';

type LaunchTask = z.infer<typeof PlanDraftLaunchView>['tasks'][number];
type Preview = z.infer<typeof RunPreview>;
type Selection = z.infer<typeof BaselineCheckSelection>;
type Tested = NonNullable<Selection['latest']>;
const LAUNCHABLE = ['proposed', 'ready'];

/** What happened to the task's launch, or what a launch would do now. */
function Execution({
  tenantId,
  task,
  preview,
}: {
  tenantId: string;
  task: LaunchTask;
  preview: Preview | null;
}) {
  const l = task.launch;
  // ADR-0128: the one-repair choice recorded for the run or the authorization.
  const repair = l?.testRepair ? (
    <span className="text-muted-foreground">May repair one failing final test</span>
  ) : null;
  if (l?.outcome === 'started')
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2">
        <StatusBadge status="running" text="Started" />
        {l.runId && <Link href={`/t/${tenantId}/run/${l.runId}`}>View run</Link>}
        {/* ADR-0133: the tested commit the run was pinned to at launch. */}
        {l.baselineSha && (
          <span className="text-muted-foreground">
            From tested <Mono>{l.baselineSha.slice(0, 12)}</Mono>
          </span>
        )}
        {repair}
      </span>
    );
  if (l?.outcome === 'authorized') {
    if (l.intentState === 'consumed') return <StatusBadge status="running" text="Started" />;
    if (l.intentState === 'failed')
      return (
        <span className="inline-flex flex-wrap items-center gap-x-2">
          <StatusBadge status="failed" text="Authorization failed" />
          <Link href={`/t/${tenantId}/task/${task.taskId}`}>See why</Link>
        </span>
      );
    if (l.intentState === 'cancelled')
      return <span className="text-muted-foreground">Authorization cancelled</span>;
    return (
      <span className="inline-flex flex-wrap items-center gap-x-2">
        <StatusBadge status="pending" text="Starts when ready" />
        {repair}
      </span>
    );
  }
  if (!LAUNCHABLE.includes(task.state))
    return <span className="text-muted-foreground">{task.state.replace('_', ' ')}</span>;
  const block = preview?.reasons.find(
    (r) => r.blocking && r.code !== 'task_not_ready' && r.code !== 'dependency_open',
  );
  if (block) return <span className="text-warning">{block.message}</span>;
  return (
    <span className="text-muted-foreground">
      Not launched{task.waitsFor.length ? ' · will wait' : ' · can start now'}
    </span>
  );
}

/**
 * "Authorize execution" for an applied plan (ADR-0062). Applying created proposed tasks and
 * started nothing; here a person chooses who runs each one (and a repository when the work needs
 * one). Tasks that wait for nothing start now; the others get a one-shot authorization that
 * starts them once the work they wait for is accepted. Each is bound to the version shown.
 */
export async function LaunchSection({
  tenantId,
  objectiveId,
  draftId,
  companyId,
  projectId,
  write,
}: {
  tenantId: string;
  objectiveId: string;
  draftId: string;
  companyId: string;
  projectId: string;
  write: boolean;
}) {
  const t = { tenantId };
  const view = must(
    await api(PlanDraftLaunchView, `/v1/plan-drafts/${encodeURIComponent(draftId)}/launch`, t),
  );
  const open = view.tasks.filter((x) => !x.launch && LAUNCHABLE.includes(x.state));
  const agents =
    write && open.length
      ? must(
          await api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t),
        ).items.filter((a) => a.status === 'active')
      : [];
  const first = agents[0];
  // Readiness of each task not yet launched, for the first employee offered (RUN-013 preview).
  const previews = new Map<string, Preview>();
  if (first)
    await Promise.all(
      open.map(async (x) => {
        const r = await api(
          RunPreview,
          `/v1/tasks/${encodeURIComponent(x.taskId)}/run-preview?agentId=${encodeURIComponent(first.id)}`,
          t,
        );
        if (r.ok) previews.set(x.taskId, r.data);
      }),
    );
  // ADR-0133: a current passing baseline check of each item that can start now, for the first
  // employee offered (the same selection the setup panel shows); the launch re-checks it.
  const tested = new Map<string, { check: Tested; where: string }>();
  if (first && write)
    await Promise.all(
      open
        .filter((x) => x.repositoryId && x.waitsFor.length === 0)
        .map(async (x) => {
          const r = await api(
            BaselineCheckSelection,
            `/v1/tasks/${encodeURIComponent(x.taskId)}/baseline-check?agentId=${encodeURIComponent(first.id)}`,
            t,
          );
          if (!r.ok) return;
          const sel = r.data;
          const c = sel.latest;
          if (
            c?.status === 'completed' &&
            c.report?.passed === true &&
            sel.current &&
            !sel.unavailable &&
            sel.canRequest
          )
            tested.set(x.taskId, {
              check: c,
              where:
                sel.execution === 'pool'
                  ? `the private worker pool${sel.workerPoolName ? ` ${sel.workerPoolName}` : ''}`
                  : 'the platform worker',
            });
        }),
    );
  const repositories =
    write && open.length
      ? (
          await Promise.all(
            must(
              await api(
                ApplicationPage,
                `/v1/companies/${encodeURIComponent(companyId)}/applications?limit=100`,
                t,
              ),
            )
              .items.filter((a) => a.owningProjectId === projectId)
              .slice(0, 20)
              .map(
                async (a) =>
                  must(
                    await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(a.id)}`, t),
                  ).repositories,
              ),
          )
        ).flat()
      : [];
  const waiting = open.some((x) => x.waitsFor.length > 0);
  const fields: FieldSpec[] = open.flatMap((x): FieldSpec[] => [
    {
      kind: 'checkbox',
      name: `include:${x.taskId}`,
      label: `Launch “${x.title}”`,
      defaultChecked: true,
    },
    {
      kind: 'select',
      name: `agent:${x.taskId}`,
      label: `Employee for “${x.title}”`,
      options: agents.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` })),
    },
    ...(repositories.length
      ? [
          {
            kind: 'select' as const,
            name: `repo:${x.taskId}`,
            label: `Repository for “${x.title}”`,
            defaultValue: x.repositoryId ?? '',
            options: [
              {
                value: '',
                label: x.repositoryId ? 'Keep the attached one' : 'None (no code changes)',
              },
              ...repositories.map((r) => ({ value: r.id, label: `${r.ownerName}/${r.repoName}` })),
            ],
          },
        ]
      : []),
    // ADR-0128: a coding task (one with a repository, or offered one) may repair one failing
    // final test, whether it starts now or when its dependencies clear.
    ...(x.repositoryId || repositories.length
      ? [
          {
            kind: 'checkbox' as const,
            name: `testRepair:${x.taskId}`,
            label: `Let the agent fix a failing final test once for “${x.title}”`,
            help: x.waitsFor.length
              ? 'Applies to the run that starts when its dependencies clear. Needs a repository and an employee with workspace tools.'
              : 'Needs a repository and an employee with workspace tools.',
          },
        ]
      : []),
    ...((): FieldSpec[] => {
      const b = tested.get(x.taskId);
      if (!b || !first) return [];
      const c = b.check;
      return [
        {
          kind: 'checkbox',
          name: `baseline:${x.taskId}`,
          label: `Start “${x.title}” from this tested revision`,
          help: `${c.repositoryName}, ${c.defaultBranch} at ${c.commitSha.slice(0, 12)}; runner ${c.profile.runner} (${c.profile.version === 0 ? 'platform default profile' : `profile version ${c.profile.version}`}); on ${b.where}. Checked for ${first.name}: another employee, another repository, or a branch that moved since refuses this task alone, and nothing changes for it.`,
        },
      ];
    })(),
    { kind: 'hidden', name: `version:${x.taskId}`, value: String(x.version) },
  ]);
  if (waiting)
    fields.push({
      kind: 'select',
      name: 'expiresInDays',
      label: 'Authorizations for waiting tasks expire after',
      defaultValue: '7',
      options: [
        { value: '1', label: '1 day' },
        { value: '3', label: '3 days' },
        { value: '7', label: '7 days (the longest)' },
      ],
    });
  const started = view.tasks.filter((x) => x.launch).length;

  return (
    <div className="border-t">
      <div className="grid gap-1.5 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="m-0 text-sm font-semibold">Authorize execution</h3>
          {open.length > 0 && agents.length > 0 && (
            <FormOverlay
              kind="sheet"
              size="sm"
              variant="default"
              trigger="Authorize execution"
              title="Authorize execution"
              description="Tasks that wait for nothing start now. The others are authorized to start once the work they wait for is accepted. Each is bound to the version you see; a later change of a task voids it."
            >
              <ActionForm
                id="launch-plan"
                action={launchPlanAction.bind(
                  null,
                  tenantId,
                  objectiveId,
                  draftId,
                  open.map((x) => {
                    // ADR-0133: only the check id is sent; the API resolves the rest.
                    const b = tested.get(x.taskId);
                    return {
                      id: x.taskId,
                      title: x.title,
                      ...(b ? { baselineCheckId: b.check.id } : {}),
                    };
                  }),
                )}
                idempotencyKey={randomUUID()}
                fields={fields}
                submit="Authorize and start"
                pending="Authorizing…"
              />
            </FormOverlay>
          )}
        </div>
        <p className="m-0 text-muted-foreground">
          {started === 0
            ? 'Applying created the tasks; nothing runs until you authorize it.'
            : `${started} of ${view.tasks.length} ${view.tasks.length === 1 ? 'task' : 'tasks'} launched from this plan.`}
          {write &&
            open.length > 0 &&
            agents.length === 0 &&
            ' No AI employee is active in this company; resume or add one to launch these tasks.'}
        </p>
      </div>
      {view.tasks.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">Task</TableHead>
              <TableHead className="max-sm:hidden">Waits for</TableHead>
              <TableHead className="pr-4">Execution</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {view.tasks.map((x) => (
              <TableRow key={x.taskId}>
                <TableCell className="pl-4 whitespace-normal [overflow-wrap:anywhere]">
                  <Link href={`/t/${tenantId}/task/${x.taskId}`}>{x.title}</Link>
                  <span className="mt-0.5 block text-muted-foreground sm:hidden">
                    {x.waitsFor.length
                      ? `Waits for ${x.waitsFor.map((w) => w.title).join(', ')}`
                      : 'Waits for nothing'}
                  </span>
                </TableCell>
                <TableCell className="whitespace-normal text-muted-foreground max-sm:hidden">
                  {x.waitsFor.length ? x.waitsFor.map((w) => w.title).join(', ') : 'Nothing'}
                </TableCell>
                <TableCell className="pr-4 whitespace-normal">
                  <Execution
                    tenantId={tenantId}
                    task={x}
                    preview={previews.get(x.taskId) ?? null}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
