import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import {
  AgentList,
  ApplicationDetail,
  ApplicationPage,
  PlanDraftLaunchView,
  PlanLaunchPreview,
} from '@aicos/contracts';
import type { z } from 'zod';
import { Mono, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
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
import { LaunchRows } from './launch-fields';
import type { LaunchRowPreview } from './launch-preview-actions';

type LaunchTask = z.infer<typeof PlanDraftLaunchView>['tasks'][number];
const LAUNCHABLE = ['proposed', 'ready'];

/** What happened to the task's launch, or what a launch would do now. */
function Execution({
  tenantId,
  task,
  preview,
}: {
  tenantId: string;
  task: LaunchTask;
  preview: LaunchRowPreview | null;
}) {
  const l = task.launch;
  // ADR-0128: the one-repair choice recorded for the run or the authorization.
  const repair = l?.testRepair ? (
    <span className="text-muted-foreground">May repair one failing final test</span>
  ) : null;
  // ADR-0174: the publish gate recorded for the run or the authorization.
  const gate = l?.publishOnlyIfGreen ? (
    <span className="text-muted-foreground">Publishes only if the final tests pass</span>
  ) : null;
  // ADR-0185: the "repository change required" choice recorded for the run or the authorization.
  const change = l?.repositoryChangeRequired ? (
    <span className="text-muted-foreground">Must change the repository</span>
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
        {gate}
        {change}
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
        {gate}
        {change}
      </span>
    );
  }
  if (!LAUNCHABLE.includes(task.state))
    return <span className="text-muted-foreground">{task.state.replace('_', ' ')}</span>;
  const block = preview?.blocking;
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
  // ADR-0139: each row not yet launched, previewed for the first employee offered and the
  // repository attached now. The sheet reads a row again whenever its employee or repository
  // changes (LaunchRows); the table shows the first employee's readiness.
  const previews = new Map<string, LaunchRowPreview>();
  if (first)
    await Promise.all(
      open.map(async (x) => {
        const r = await api(
          PlanLaunchPreview,
          `/v1/plan-drafts/${encodeURIComponent(draftId)}/launch-preview?taskId=${encodeURIComponent(x.taskId)}&agentId=${encodeURIComponent(first.id)}`,
          t,
        );
        if (r.ok) previews.set(x.taskId, r.data);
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
                  open.map((x) => ({ id: x.taskId, title: x.title })),
                )}
                idempotencyKey={randomUUID()}
                fields={[]}
                submit="Authorize and start"
                pending="Authorizing…"
              >
                <LaunchRows
                  tenantId={tenantId}
                  draftId={draftId}
                  defaultAgentId={first?.id ?? ''}
                  agents={agents.map((a) => ({ value: a.id, label: `${a.name} (${a.roleTitle})` }))}
                  repositories={repositories.map((r) => ({
                    value: r.id,
                    label: `${r.ownerName}/${r.repoName}`,
                  }))}
                  expiry={waiting}
                  rows={open.map((x) => ({
                    taskId: x.taskId,
                    title: x.title,
                    version: x.version,
                    repositoryId: x.repositoryId,
                    waits: x.waitsFor.length > 0,
                    initial: previews.get(x.taskId) ?? null,
                  }))}
                />
              </ActionForm>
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
