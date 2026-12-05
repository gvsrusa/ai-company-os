import Link from 'next/link';
import { Peek } from '@/components/peek';
import { randomUUID } from 'node:crypto';
import {
  ACTIVE_TASK_STATES,
  ApplicationDetail,
  ApplicationPage,
  CodingSetup,
  Company,
  DesignBriefList,
  DesignSystemDetail,
  DesignSystemList,
  ObjectiveList,
  Project,
  ProjectDesignSystem,
  ProjectDashboard,
  ProjectNextTask,
  RequirementList,
  RunnableWork,
  TaskPage,
  TimelinePage,
} from '@aicos/contracts';
import { FolderOpen, ListTodo, Plus } from 'lucide-react';
import { ago, label, when } from '@/components/chrome';
import { ListPages, Mono, PageHead, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { CapabilityQueueSection } from '@/components/portfolio-bits';
import { createTaskAction } from '@/app/runtime-actions';
import { createBriefAction } from '@/app/engineering-actions';
import { adoptDesignSystemAction } from '@/app/design-actions';
import { createRequirementAction, linkObjectiveAction } from '@/app/work-actions';
import { personFields, personLabel } from '@/components/person';
import { RailPlace } from '@/components/rail';
import { citedText } from '@/components/acceptance-receipt';
import { attentionItems, type AttentionItem } from '@/components/attention';
import { api } from '@/server/api';
import {
  canCreateProjects,
  canManageCompanies,
  canSelfReview,
  loadPeople,
  loadReviewerIds,
  loadTenant,
  must,
} from '@/server/data';
import type { Metadata } from 'next';
import { CodingSetupPanel } from './coding-setup';
import { RunnableWorkSection } from './runnable-work';
import { NextTaskSection } from './next-task';
import { coordinatorName } from '@/components/task-coordinator';
import { setTaskCoordinatorAction } from '@/app/task-coordinator-actions';
import { SpendLimitSection } from './spend-limit';
import { holdFilters, OutstandingHoldsSection } from './outstanding-holds';

/** Page title (WCAG 2.4.2): the project's name; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
}): Promise<Metadata> {
  const { tenantId, projectId } = await params;
  // ponytail: a second read of the project per request; share it with the page if it shows up
  // in timings.
  const r = await api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, { tenantId });
  return { title: r.ok ? r.data.name : 'Project' };
}

export const dynamic = 'force-dynamic';

const words = (s: string) => label(s.replace(/_/g, ' '));
const n = (v: number) => v.toLocaleString('en-US');
const plural = (c: number, one: string, many = `${one}s`) => `${n(c)} ${c === 1 ? one : many}`;

/**
 * ADR-0144: active states, in the order people should look at them (failed and blocked first).
 * The API orders the Active view by the same list, so the counts and the rows agree.
 */
const ACTIVE = ACTIVE_TASK_STATES;
type ActiveState = (typeof ACTIVE)[number];
const FINISHED = ['accepted', 'cancelled'] as const;
/** ADR-0192: the Active view's responsible-person filters. */
const COORDINATOR_FILTERS = ['mine', 'unclaimed'] as const;
const stateWord = (s: string) => s.replace(/_/g, ' ');
const TABS = ['tasks', 'plan', 'design', 'activity'] as const;

/**
 * The first-run checklist (ADR-0098), for the task the founder chose to check when they chose
 * one; a choice that is no longer an open task with a repository falls back to the search.
 */
async function loadCodingSetup(
  p: string,
  setupTask: string | undefined,
  t: { tenantId: string },
  /** ADR-0106: continue the pair scan ("Check more pairs"); a refused cursor starts afresh. */
  setupCursor?: string,
  /** ADR-0187: look for other work instead of following the project's Next task. */
  setupScan?: string,
) {
  const task =
    setupTask && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(setupTask)
      ? setupTask
      : undefined;
  const scan = setupScan === 'all' ? '&scan=all' : '';
  if (setupCursor && setupCursor.length <= 4096) {
    const q = new URLSearchParams({ ...(task ? { task } : {}), cursor: setupCursor });
    const more = await api(CodingSetup, `/v1/projects/${p}/coding-setup?${q.toString()}${scan}`, t);
    if (more.ok) return more.data;
  }
  const chosen = task
    ? await api(CodingSetup, `/v1/projects/${p}/coding-setup?task=${task}`, t)
    : null;
  if (chosen?.ok) return chosen.data;
  return must(
    await api(CodingSetup, `/v1/projects/${p}/coding-setup${scan ? '?scan=all' : ''}`, t),
  );
}

/**
 * ADR-0187: the project's Next task, continuing its employee check when asked ("Check more
 * employees"); a continuation the API refuses (another reader's, altered) reads it afresh.
 */
async function loadNextTask(
  p: string,
  t: { tenantId: string },
  cursor?: string,
  /** ADR-0191: "Find an employee for this task" (a task naming no repository). */
  find?: boolean,
) {
  if ((cursor && cursor.length <= 4096) || find) {
    const qs = new URLSearchParams({
      ...(find ? { find: 'employee' } : {}),
      ...(cursor && cursor.length <= 4096 ? { cursor } : {}),
    }).toString();
    // A refusal (another reader's cursor, the choice now names another project's repository)
    // reads the Next task afresh.
    const more = await api(ProjectNextTask, `/v1/projects/${p}/next-task?${qs}`, t);
    if (more.ok) return more.data;
  }
  return must(await api(ProjectNextTask, `/v1/projects/${p}/next-task`, t));
}

/**
 * ADR-0152: "Find runnable work", read only when asked (`?find=1`); a continuation the API
 * refuses (another scan, an altered cursor) starts a fresh scan instead.
 */
async function loadRunnableWork(p: string, t: { tenantId: string }, cursor?: string) {
  if (cursor && cursor.length <= 4096) {
    const more = await api(
      RunnableWork,
      `/v1/projects/${p}/runnable-work?cursor=${encodeURIComponent(cursor)}`,
      t,
    );
    if (more.ok) return more;
  }
  return api(RunnableWork, `/v1/projects/${p}/runnable-work`, t);
}

export default async function ProjectRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; projectId: string }>;
  searchParams: Promise<{
    tab?: string;
    timeline?: string;
    /** ADR-0144: the Active view's cursor. */
    cursor?: string;
    /** ADR-0144: the Finished view's own cursor. */
    finished?: string;
    /** ADR-0144: one active state to list (a state count opens it). */
    taskState?: string;
    /** ADR-0192: `mine` or `unclaimed`, by the task's responsible person. */
    taskCoordinator?: string;
    holds?: string;
    holdsMonth?: string;
    holdsState?: string;
    /** ADR-0098: a ready task to check in the first-run checklist instead of the search. */
    setupTask?: string;
    /** ADR-0106: where the first-run pair scan stopped ("Check more pairs"). */
    setupCursor?: string;
    /** ADR-0187: `all` looks for other work instead of following the Next task. */
    setupScan?: string;
    /** ADR-0187: where the Next task's employee check stopped ("Check more employees"). */
    nextCursor?: string;
    /** ADR-0191: `employee` runs the Next task's repository-free employee check. */
    nextFind?: string;
    /** ADR-0152: "Find runnable work" was asked for, and where its scan stopped. */
    find?: string;
    findCursor?: string;
  }>;
}) {
  const { tenantId, projectId } = await params;
  const query = await searchParams;
  const { tab: asked, timeline: olderThan, cursor: requestedCursor } = query;
  const holds = holdFilters(query);
  // An older page of the timeline lives on the Activity tab.
  const tab = TABS.find((x) => x === asked) ?? (olderThan ? 'activity' : 'tasks');
  const cursor = tab === 'tasks' ? requestedCursor : undefined;
  const finishedCursor = tab === 'tasks' ? query.finished : undefined;
  const filter = ACTIVE.find((s) => s === query.taskState);
  // ADR-0144: two project-wide views, each filtered and ordered by the API before its limit.
  const activeQuery = new URLSearchParams({ view: 'active', limit: '50' });
  if (filter) activeQuery.set('state', filter);
  const coordinator = COORDINATOR_FILTERS.find((c) => c === query.taskCoordinator);
  if (coordinator) activeQuery.set('coordinator', coordinator);
  if (cursor) activeQuery.set('cursor', cursor);
  const finishedQuery = new URLSearchParams({ view: 'finished', limit: '25' });
  if (finishedCursor) finishedQuery.set('cursor', finishedCursor);
  const t = { tenantId };
  const p = encodeURIComponent(projectId);
  const [
    tenant,
    project,
    activeTasks,
    finishedTasks,
    briefs,
    dash,
    requirements,
    timeline,
    people,
    codingSetup,
    reviewerIds,
    runnable,
    nextTask,
  ] = await Promise.all([
    loadTenant(tenantId),
    api(Project, `/v1/projects/${encodeURIComponent(projectId)}`, t).then(must),
    tab === 'tasks'
      ? api(TaskPage, `/v1/projects/${p}/tasks?${activeQuery}`, t).then(must)
      : { items: [], nextCursor: null },
    tab === 'tasks'
      ? api(TaskPage, `/v1/projects/${p}/tasks?${finishedQuery}`, t).then(must)
      : { items: [], nextCursor: null },
    api(DesignBriefList, `/v1/projects/${encodeURIComponent(projectId)}/design-briefs`, t).then(
      must,
    ),
    api(ProjectDashboard, `/v1/projects/${p}/dashboard`, t).then(must),
    api(RequirementList, `/v1/projects/${p}/requirements`, t).then(must),
    tab === 'activity'
      ? api(
          TimelinePage,
          `/v1/projects/${p}/timeline?limit=20${olderThan ? `&cursor=${encodeURIComponent(olderThan)}` : ''}`,
          t,
        ).then(must)
      : { items: [], nextCursor: null },
    loadPeople(tenantId),
    // The coding checklist sits on the Tasks tab; other tabs do not read it.
    tab === 'tasks'
      ? loadCodingSetup(p, query.setupTask, t, query.setupCursor, query.setupScan)
      : null,
    // ADR-0094: the reviewer picker offers only who may decide a review.
    loadReviewerIds(tenantId),
    tab === 'tasks' && query.find === '1' ? loadRunnableWork(p, t, query.findCursor) : null,
    // ADR-0182: the project's Next task, above the active list.
    tab === 'tasks' ? loadNextTask(p, t, query.nextCursor, query.nextFind === 'employee') : null,
  ]);
  const write = canCreateProjects(tenant.role);
  const [company, apps, objectives, adoption, systems] = await Promise.all([
    api(Company, `/v1/companies/${encodeURIComponent(project.companyId)}`, t).then(must),
    write
      ? api(
          ApplicationPage,
          `/v1/companies/${encodeURIComponent(project.companyId)}/applications?limit=100`,
          t,
        ).then(must)
      : { items: [] },
    api(ObjectiveList, `/v1/companies/${encodeURIComponent(project.companyId)}/objectives`, t).then(
      must,
    ),
    tab === 'design'
      ? api(ProjectDesignSystem, `/v1/projects/${p}/design-system`, t).then(must)
      : null,
    tab === 'design' && write
      ? api(
          DesignSystemList,
          `/v1/companies/${encodeURIComponent(project.companyId)}/design-systems`,
          t,
        ).then(must)
      : { items: [] },
  ]);
  const systemVersions = (
    await Promise.all(
      systems.items.map((ds) =>
        api(DesignSystemDetail, `/v1/design-systems/${ds.id}`, t).then(must),
      ),
    )
  ).flatMap((d) =>
    d.versions.map((v) => ({ value: v.id, label: `${d.designSystem.name} ${v.version}` })),
  );
  const objective = objectives.items.find((o) => o.id === project.objectiveId);
  // Repositories of the applications this project owns: the ones its tasks may change.
  const owned = apps.items.filter((a) => a.owningProjectId === projectId);
  const details = await Promise.all(
    owned.map((a) => api(ApplicationDetail, `/v1/applications/${a.id}`, t).then(must)),
  );
  const repos = details.flatMap((d) =>
    d.repositories.map((r) => ({
      value: r.id,
      label: `${r.ownerName}/${r.repoName}${r.verificationStatus === 'verified' ? '' : ' (not verified)'}`,
    })),
  );
  const base = `/t/${tenantId}`;
  const here = `${base}/p/${projectId}`;
  const me = people.me.id;
  const byState = dash.counts.tasksByState;
  const total = Object.values(byState).reduce((sum, c) => sum + c, 0);
  const empty = total === 0 && activeTasks.items.length === 0 && finishedTasks.items.length === 0;

  // ---- Needs your attention: only items the signed-in person can act on (spec §2).
  const attention = attentionItems({ dash, me, canAct: write, projectId, base });
  const row = (i: AttentionItem) => (
    <li
      key={i.key}
      className="row-quiet flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5"
    >
      <span className="min-w-52 flex-1">
        <strong className="font-medium">{i.kind}:</strong> {i.title}
        <span className="block text-muted-foreground">
          Owner: {i.owner}. Status: {i.status}.
        </span>
      </span>
      <Link
        data-slot="button"
        className={buttonVariants({ variant: 'outline', size: 'sm' })}
        href={i.href}
      >
        {i.action}
        <span className="sr-only">: {i.title}</span>
      </Link>
    </li>
  );

  // ---- Active tasks: the API's project-wide Active view, failed and blocked first (ADR-0144).
  const active = activeTasks.items;
  const finished = finishedTasks.items;
  const activeTotal = ACTIVE.reduce((sum, s) => sum + (byState[s] ?? 0), 0);
  const finishedTotal = FINISHED.reduce((sum, s) => sum + (byState[s] ?? 0), 0);
  // The other list's cursor and the filter survive paging either list.
  const keepActive = {
    ...(filter ? { taskState: filter } : {}),
    ...(coordinator ? { taskCoordinator: coordinator } : {}),
    ...(cursor ? { cursor } : {}),
  };
  const keepFinished = {
    ...(filter ? { taskState: filter } : {}),
    ...(coordinator ? { taskCoordinator: coordinator } : {}),
    ...(finishedCursor ? { finished: finishedCursor } : {}),
  };
  const stateHref = (s: ActiveState) =>
    `${here}?${new URLSearchParams({
      taskState: s,
      ...(coordinator ? { taskCoordinator: coordinator } : {}),
      ...(finishedCursor ? { finished: finishedCursor } : {}),
    })}#tasks-h`;
  // ADR-0192: All / Mine / Unclaimed, keeping the state filter and the Finished cursor.
  const coordinatorHref = (c: (typeof COORDINATOR_FILTERS)[number] | undefined) => {
    const q = new URLSearchParams({
      ...(filter ? { taskState: filter } : {}),
      ...(c ? { taskCoordinator: c } : {}),
      ...(finishedCursor ? { finished: finishedCursor } : {}),
    }).toString();
    return `${here}${q ? `?${q}` : ''}#tasks-h`;
  };
  // Each count opens the list of that state; the one shown is marked current.
  const counted = (states: readonly ActiveState[], urgentText: boolean) =>
    states.flatMap((s) => {
      const c = byState[s] ?? 0;
      if (c === 0) return [];
      return [
        <Link
          key={s}
          href={stateHref(s)}
          aria-current={filter === s ? 'true' : undefined}
          className={`${urgentText ? 'font-medium text-destructive' : 'text-muted-foreground'} ${filter === s ? 'underline' : 'no-underline hover:underline focus-visible:underline'}`}
        >
          {n(c)} {stateWord(s)}
        </Link>,
      ];
    });
  const counts = [...counted(['failed', 'blocked'], true), ...counted(ACTIVE.slice(2), false)];
  const blockerOf = new Map(dash.blockers.map((b) => [b.task.id, b]));
  const reasonLine = (taskId: string, state: string, updatedAt: string) => {
    const r = blockerOf.get(taskId)?.reasons[0];
    if (r?.kind === 'failed_run')
      return (
        <>
          <strong>Run failed</strong>
          {r.run?.endedAt ? ` ${ago(r.run.endedAt)}` : ''}
          {r.run?.failureReason ? `, ${r.run.failureReason}` : ''}
        </>
      );
    if (r?.kind === 'manual')
      return (
        <>
          <strong>Blocked:</strong> {r.reason}
        </>
      );
    if (r?.kind === 'dependency')
      return (
        <>
          <strong>Waiting on</strong> “{r.task.title}” ({stateWord(r.task.state)})
        </>
      );
    if (r?.kind === 'capability_request')
      return (
        <>
          <strong>
            Blocked by {r.owner.type === 'project' ? r.owner.projectName : 'a request'}:
          </strong>{' '}
          “{r.request.title}” ({stateWord(r.request.state)})
        </>
      );
    return state === 'failed' || state === 'blocked' ? (
      <>
        <strong>{label(state)}</strong>, updated {ago(updatedAt)}
      </>
    ) : (
      <>Updated {ago(updatedAt)}</>
    );
  };
  const taskRow = (x: (typeof active)[number]) => (
    <li
      key={x.id}
      className="row-quiet flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5"
    >
      <Link
        className="min-w-40 flex-1 font-medium text-foreground no-underline hover:underline focus-visible:underline"
        href={`${base}/task/${x.id}`}
      >
        {x.title}
      </Link>
      <span className="text-muted-foreground">{reasonLine(x.id, x.state, x.updatedAt)}</span>
      {/* ADR-0192: the Active view names who is responsible; unclaimed work can be taken here. */}
      {x.coordinator !== undefined && (
        <span className="text-[13px] text-muted-foreground">
          {x.coordinator ? coordinatorName(x.coordinator) : 'Unclaimed'}
        </span>
      )}
      <StatusBadge status={x.state} />
      {x.coordinator === null && write && (
        <ActionForm
          id={`take-${x.id}`}
          action={setTaskCoordinatorAction.bind(null, tenantId, x.id, projectId, 0)}
          submit={
            <>
              Take responsibility<span className="sr-only">: {x.title}</span>
            </>
          }
          pending="Saving…"
          secondary
          compact
          fields={[{ kind: 'hidden', name: 'coordinatorId', value: me }]}
        />
      )}
      <Peek tenantId={tenantId} kind="task" id={x.id} name={x.title} />
    </li>
  );

  const verified = requirements.items.filter((r) => r.trace === 'verified').length;
  const asConsumer = dash.capabilityRequests.asConsumer;
  const asProvider = dash.capabilityRequests.asProvider;
  const showTimeline = timeline.items.length > 0 || Boolean(olderThan);
  const quiet =
    dash.counts.runs === 0 && asConsumer.length === 0 && asProvider.length === 0 && !showTimeline;

  const newTask = (text: string) => (
    <FormOverlay
      kind="sheet"
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title={empty ? 'Create the first task' : 'New task'}
      description="A task describes one piece of work for a person or an AI employee, and how a reviewer will judge the result."
    >
      <ActionForm
        id="task"
        action={createTaskAction.bind(null, tenantId, projectId)}
        idempotencyKey={randomUUID()}
        submit="Create task"
        pending="Creating…"
        fields={[
          { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
          { kind: 'textarea', name: 'description', label: 'Description', maxLength: 10000 },
          {
            kind: 'textarea',
            name: 'acceptanceCriteria',
            label: 'Acceptance criteria',
            help: 'One per line. A reviewer checks the result against these before accepting.',
            maxLength: 10000,
          },
          {
            kind: 'select',
            name: 'repositoryId',
            label: 'Repository to change',
            defaultValue: '',
            options: [{ value: '', label: 'None (no code changes)' }, ...repos],
          },
          {
            kind: 'select',
            name: 'designBriefId',
            label: 'Design brief',
            defaultValue: '',
            options: [
              { value: '', label: 'None' },
              ...briefs.items.map((b) => ({ value: b.id, label: b.title })),
            ],
          },
          ...personFields('reviewerUserId', 'Reviewer', people, null, {
            noneLabel: 'No named reviewer',
            excludeSelf: !canSelfReview(tenant.role),
            only: reviewerIds,
          }),
        ]}
      />
    </FormOverlay>
  );

  return (
    <>
      <RailPlace companyId={company.id} label={project.name} />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`${base}/c/${company.id}`}>{company.name}</Link> ›{' '}
        {objective && (
          <>
            <Link href={`${base}/o/${objective.id}`}>{objective.title}</Link> ›{' '}
          </>
        )}
        <span>{project.name}</span>
      </nav>
      <PageHead
        title={project.name}
        icon={<FolderOpen />}
        lede={project.description || undefined}
        meta={
          <>
            <StatusBadge status={project.status} />
            {objective ? (
              <span className="text-foreground">
                <span className="text-muted-foreground">Objective</span>{' '}
                <Link href={`${base}/o/${objective.id}`}>{objective.title}</Link>
              </span>
            ) : (
              <span>No objective linked</span>
            )}
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{project.version}</Mono>
            </span>
          </>
        }
        readOnly={
          write
            ? undefined
            : `You have read-only access (${label(tenant.role)}). Owners, admins and members create tasks.`
        }
        actions={write && !empty && newTask('New task')}
      />

      {attention.length > 0 && (
        <Section id="att-h" title="Needs your attention" count={attention.length} className="mb-5">
          <ol className="m-0 list-none divide-y p-0">{attention.map(row)}</ol>
        </Section>
      )}

      <TabNav
        label="Project sections"
        current={tab}
        href={(k) => (k === 'tasks' ? here : `${here}?tab=${k}`)}
        tabs={[
          { key: 'tasks', text: 'Tasks', count: activeTotal },
          { key: 'plan', text: 'Plan', count: requirements.items.length },
          { key: 'design', text: 'Design', count: briefs.items.length },
          { key: 'activity', text: 'Activity' },
        ]}
      />

      {codingSetup && (
        <CodingSetupPanel
          base={base}
          tenantId={tenantId}
          setup={codingSetup}
          createTask={newTask('Create a task')}
        />
      )}

      {/* ADR-0152: once the checklist no longer looks for a pair (accepted, or following a run). */}
      {tab === 'tasks' &&
        !empty &&
        codingSetup &&
        (runnable ||
          codingSetup.activation ||
          (codingSetup.firstCodingRun && !codingSetup.rescanning)) && (
          <RunnableWorkSection
            base={base}
            here={here}
            work={runnable?.ok ? runnable.data : null}
            unread={runnable ? !runnable.ok : false}
          />
        )}

      {tab === 'tasks' &&
        (empty ? (
          <Section id="tasks-h" title="Tasks">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodo aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No tasks yet</EmptyTitle>
                <EmptyDescription>
                  A task describes one piece of work for a person or an AI employee, and how a
                  reviewer will judge the result.
                  {!write && ' Owners, admins and members create tasks.'}
                </EmptyDescription>
              </EmptyHeader>
              {write && <EmptyContent>{newTask('Create the first task')}</EmptyContent>}
            </Empty>
          </Section>
        ) : (
          <div className="grid gap-5">
            {nextTask && (
              <NextTaskSection
                base={base}
                tenantId={tenantId}
                next={nextTask}
                otherWorkHref={
                  // ADR-0187: before a delivery attempt the checklist's scan over every ready
                  // task; after it, Find runnable work.
                  codingSetup &&
                  !codingSetup.activation &&
                  !(codingSetup.firstCodingRun && !codingSetup.rescanning)
                    ? `${here}?tab=tasks&setupScan=all#setup-h`
                    : `${here}?tab=tasks&find=1#runnable-h`
                }
                options={active
                  .filter((x) => x.state !== 'accepted' && x.state !== 'cancelled')
                  .map((x) => ({ id: x.id, title: x.title }))}
              />
            )}
            <Section
              id="tasks-h"
              title={`${coordinator === 'mine' ? 'Your ' : coordinator === 'unclaimed' ? 'Unclaimed ' : ''}${
                filter
                  ? `${coordinator ? stateWord(filter) : label(stateWord(filter))} tasks`
                  : coordinator
                    ? 'active tasks'
                    : 'Active tasks'
              }`}
              // The state counts do not split by responsible person.
              {...(coordinator ? {} : { count: filter ? (byState[filter] ?? 0) : activeTotal })}
              action={
                counts.length > 0 && (
                  <p className="m-0 flex flex-wrap text-[13px] text-muted-foreground">
                    {counts.map((c, i) => (
                      <span key={c.key}>
                        {i > 0 && <span aria-hidden="true">,&nbsp;</span>}
                        {c}
                      </span>
                    ))}
                    {filter && (
                      <span>
                        <span aria-hidden="true">,&nbsp;</span>
                        <Link
                          href={`${here}?${new URLSearchParams({
                            ...(coordinator ? { taskCoordinator: coordinator } : {}),
                            ...(finishedCursor ? { finished: finishedCursor } : {}),
                          })}#tasks-h`}
                        >
                          All active
                        </Link>
                      </span>
                    )}
                  </p>
                )
              }
            >
              <nav
                aria-label="Active tasks by responsible person"
                className="flex flex-wrap gap-x-3 border-b px-4 py-2 text-[13px]"
              >
                {(
                  [
                    [undefined, 'All'],
                    ['mine', 'Mine'],
                    ['unclaimed', 'Unclaimed'],
                  ] as const
                ).map(([c, text]) => (
                  <Link
                    key={text}
                    href={coordinatorHref(c)}
                    aria-current={coordinator === c ? 'true' : undefined}
                    className={
                      coordinator === c
                        ? 'font-medium text-foreground underline'
                        : 'text-muted-foreground no-underline hover:underline focus-visible:underline'
                    }
                  >
                    {text}
                  </Link>
                ))}
              </nav>
              {active.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">
                  {cursor
                    ? 'No more tasks here. They may have changed since the last page.'
                    : coordinator === 'mine'
                      ? `You are not responsible for any ${filter ? `${stateWord(filter)} ` : 'active '}tasks. Take one from Unclaimed.`
                      : coordinator === 'unclaimed'
                        ? `Every ${filter ? `${stateWord(filter)} ` : 'active '}task has someone responsible.`
                        : filter
                          ? `No ${stateWord(filter)} tasks.`
                          : 'No active tasks.'}
                </p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">{active.map(taskRow)}</ul>
              )}
              <ListPages
                label={filter ? `${label(stateWord(filter))} task pages` : 'Active task pages'}
                base={here}
                anchor="tasks-h"
                cursor={cursor}
                nextCursor={activeTasks.nextCursor}
                keep={keepFinished}
              />
            </Section>
            {(finishedTotal > 0 || finished.length > 0 || finishedCursor) && (
              <Section id="finished-h" title="Finished tasks" count={finishedTotal}>
                {finished.length === 0 ? (
                  <p className="m-0 px-4 py-5 text-muted-foreground">
                    No more finished tasks here.
                  </p>
                ) : (
                  <ul className="m-0 list-none divide-y p-0">{finished.map(taskRow)}</ul>
                )}
                <ListPages
                  label="Finished task pages"
                  base={here}
                  anchor="finished-h"
                  param="finished"
                  cursor={finishedCursor}
                  nextCursor={finishedTasks.nextCursor}
                  keep={keepActive}
                />
              </Section>
            )}
          </div>
        ))}

      {tab === 'plan' && (
        <div className="grid gap-5">
          <Section
            id="objective-h"
            title="Objective"
            action={
              write &&
              objectives.items.length > 0 && (
                <FormOverlay
                  trigger={objective ? 'Change objective' : 'Link an objective'}
                  size="sm"
                  title="Objective"
                  description="The company objective this project serves."
                >
                  <ActionForm
                    id="objective"
                    action={linkObjectiveAction.bind(null, tenantId, projectId, project.version)}
                    submit="Save link"
                    pending="Saving…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'objectiveId',
                        label: 'Objective',
                        defaultValue: project.objectiveId ?? '',
                        options: [
                          { value: '', label: 'None' },
                          ...objectives.items.map((o) => ({
                            value: o.id,
                            label: `${o.title} (${o.status})`,
                          })),
                        ],
                      },
                    ]}
                  />
                </FormOverlay>
              )
            }
          >
            {objective ? (
              <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                <span>
                  Serves{' '}
                  <Link className="font-medium" href={`${base}/o/${objective.id}`}>
                    {objective.title}
                  </Link>
                </span>
                <StatusBadge status={objective.status} />
              </p>
            ) : (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                Not linked to a company objective.
              </p>
            )}
          </Section>

          <Section
            id="requirements-h"
            title="Requirements"
            count={requirements.items.length}
            action={
              write && (
                <FormOverlay
                  trigger={
                    <>
                      <Plus aria-hidden="true" />
                      New requirement
                    </>
                  }
                  size="sm"
                  title="New requirement"
                >
                  <ActionForm
                    id="requirement"
                    action={createRequirementAction.bind(null, tenantId, projectId)}
                    idempotencyKey={randomUUID()}
                    submit="Add requirement"
                    pending="Adding…"
                    fields={[
                      {
                        kind: 'textarea',
                        name: 'statement',
                        label: 'Requirement statement',
                        maxLength: 2000,
                      },
                      { kind: 'textarea', name: 'rationale', label: 'Rationale', maxLength: 5000 },
                    ]}
                  />
                </FormOverlay>
              )
            }
          >
            <p className="m-0 border-b px-4 py-2 text-muted-foreground">
              A requirement is verified once a linked task has been accepted with recorded evidence.
              {requirements.items.length > 0 &&
                ` ${n(verified)} of ${plural(requirements.items.length, 'requirement')} verified.`}{' '}
              Reviewer cited counts accepted tasks whose reviewer cited evidence on the acceptance
              receipt: what they consulted, not proof that every criterion passed.
            </p>
            {requirements.items.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No requirements yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Key</TableHead>
                    <TableHead>Statement</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="max-sm:hidden">Links</TableHead>
                    <TableHead>Trace</TableHead>
                    <TableHead className="pr-4 max-sm:hidden">Reviewer cited</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {requirements.items.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="pl-4 font-medium">
                        <Link href={`${base}/r/${r.id}`}>{r.key}</Link>
                      </TableCell>
                      <TableCell className="min-w-60 whitespace-normal max-sm:min-w-40">
                        {r.statement}
                        {r.replacedBy && (
                          <span className="block text-muted-foreground">
                            Replaced by{' '}
                            <Link href={`${base}/r/${r.replacedBy.id}`}>{r.replacedBy.key}</Link>
                          </span>
                        )}
                        <span className="block text-muted-foreground sm:hidden">
                          {plural(r.linkCount, 'link')}, {citedText(r.acceptanceCitations)}
                        </span>
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={r.status} />
                      </TableCell>
                      <TableCell className="max-sm:hidden">{n(r.linkCount)}</TableCell>
                      <TableCell>
                        <StatusBadge status={r.trace} />
                      </TableCell>
                      <TableCell className="pr-4 max-sm:hidden">
                        {r.acceptanceCitations.acceptedTasks === 0 ? (
                          <span className="text-muted-foreground">No accepted tasks</span>
                        ) : (
                          <span className="tabular-nums">
                            {n(r.acceptanceCitations.acceptedWithCitedEvidence)} of{' '}
                            {n(r.acceptanceCitations.acceptedTasks)} accepted
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>
        </div>
      )}

      {tab === 'design' && adoption && (
        <div className="grid gap-5">
          <Section
            id="design-system-h"
            title="Design system"
            action={
              write &&
              systemVersions.length > 0 && (
                <FormOverlay
                  trigger={adoption.configured ? 'Change version' : 'Adopt a design system'}
                  size="sm"
                  title="Design system"
                  description="New design briefs render their concepts and implementation reviews with its tokens."
                >
                  <ActionForm
                    id="adopt"
                    action={adoptDesignSystemAction.bind(
                      null,
                      tenantId,
                      projectId,
                      adoption.version,
                    )}
                    submit={adoption.configured ? 'Change version' : 'Adopt'}
                    pending="Saving…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'designSystemVersionId',
                        label: 'Design system version',
                        options: systemVersions,
                        ...(adoption.designSystemVersionId
                          ? { defaultValue: adoption.designSystemVersionId }
                          : {}),
                      },
                    ]}
                  />
                </FormOverlay>
              )
            }
          >
            {adoption.configured ? (
              <p className="m-0 px-4 py-3">
                Uses{' '}
                <Link className="font-medium" href={`${base}/ds/${adoption.designSystemId}`}>
                  {adoption.designSystemName} <Mono>{adoption.semver}</Mono>
                </Link>
                {adoption.adoptedAt && (
                  <>
                    , adopted <span className="tabular-nums">{when(adoption.adoptedAt)}</span>
                  </>
                )}
                . New design briefs render their concepts and implementation reviews with its
                tokens.
              </p>
            ) : (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                No design system adopted. Concepts render without shared tokens.
              </p>
            )}
            {write && systemVersions.length === 0 && (
              <p className="m-0 border-t px-4 py-2 text-muted-foreground">
                Publish a design system on the company&apos;s{' '}
                <Link href={`${base}/c/${company.id}/design-systems`}>Design systems</Link> page to
                adopt it here.
              </p>
            )}
          </Section>

          <Section
            id="briefs-h"
            title="Design briefs"
            count={briefs.items.length}
            action={
              write && (
                <FormOverlay
                  kind="sheet"
                  trigger={
                    <>
                      <Plus aria-hidden="true" />
                      New design brief
                    </>
                  }
                  size="sm"
                  title="New design brief"
                >
                  <ActionForm
                    id="brief"
                    action={createBriefAction.bind(null, tenantId, projectId)}
                    idempotencyKey={randomUUID()}
                    submit="Create brief"
                    pending="Creating…"
                    fields={[
                      {
                        kind: 'text',
                        name: 'title',
                        label: 'Brief title',
                        required: true,
                        maxLength: 300,
                      },
                      { kind: 'textarea', name: 'problem', label: 'Problem', maxLength: 5000 },
                      {
                        kind: 'text',
                        name: 'audience',
                        label: 'Who it is for',
                        required: true,
                        maxLength: 2000,
                      },
                      {
                        kind: 'textarea',
                        name: 'journeys',
                        label: 'User journeys',
                        help: 'One per line.',
                        maxLength: 5000,
                      },
                      {
                        kind: 'textarea',
                        name: 'acceptanceCriteria',
                        label: 'Design acceptance criteria',
                        help: 'One per line.',
                        maxLength: 5000,
                      },
                      {
                        kind: 'number',
                        name: 'deviationPercent',
                        label: 'Re-review threshold (% of pixels)',
                        help: 'An implementation that differs from the approved design by more than this needs a design re-review.',
                        min: 0,
                        max: 100,
                        defaultValue: 15,
                      },
                    ]}
                  />
                </FormOverlay>
              )
            }
          >
            {briefs.items.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No design briefs yet.</p>
            ) : (
              <ul className="m-0 list-none divide-y p-0">
                {briefs.items.map((b) => (
                  <li
                    key={b.id}
                    className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5"
                  >
                    <Link className="min-w-40 flex-1 font-medium" href={`${base}/design/${b.id}`}>
                      {b.title}
                    </Link>
                    <StatusBadge
                      status={b.status}
                      text={b.status === 'approved' ? 'Design approved' : 'Exploring'}
                    />
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}

      {tab === 'activity' && (
        <div className="grid gap-5">
          {quiet && (
            <p className="m-0 text-muted-foreground">
              Agent activity, requests between teams and the timeline appear here once work starts.
            </p>
          )}

          <SpendLimitSection
            tenantId={tenantId}
            projectId={projectId}
            manage={canManageCompanies(tenant.role)}
          />

          <OutstandingHoldsSection
            tenantId={tenantId}
            projectId={projectId}
            manage={canManageCompanies(tenant.role)}
            {...holds}
          />

          {dash.counts.runs > 0 && (
            <Section id="runs-h" title="Agent activity" count={dash.counts.runs}>
              <p className="m-0 border-b px-4 py-2 text-muted-foreground">
                All runs: {n(dash.usage.promptTokens)} prompt and {n(dash.usage.completionTokens)}{' '}
                completion tokens, {n(dash.usage.toolCalls)} tool calls.
              </p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Run</TableHead>
                    <TableHead>Task</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead className="pr-4">Started</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {dash.recentRuns.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="pl-4 font-medium">
                        <Link href={`${base}/run/${r.id}`}>
                          {r.agentName}
                          <span className="sr-only">, run of {when(r.createdAt)}</span>
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Link href={`${base}/task/${r.taskId}`}>{r.taskTitle}</Link>
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex flex-wrap items-center gap-x-2">
                          <StatusBadge status={r.state} text={words(r.state)} />
                          {r.outcome && (
                            <span className="text-muted-foreground">
                              {r.outcome.replace(/_/g, ' ')}
                            </span>
                          )}
                        </span>
                      </TableCell>
                      <TableCell>{n(r.usage.promptTokens + r.usage.completionTokens)}</TableCell>
                      <TableCell className="pr-4">
                        <span className="tabular-nums">{when(r.createdAt)}</span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          )}

          {asConsumer.length > 0 && (
            <Section id="asked-h" title="Requests to other teams" count={asConsumer.length}>
              <ul className="m-0 list-none divide-y p-0">
                {asConsumer.map((c) => (
                  <li
                    key={c.id}
                    className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5"
                  >
                    <Link className="min-w-40 flex-1 font-medium" href={`${base}/cr/${c.id}`}>
                      {c.title}
                    </Link>
                    <span className="text-muted-foreground">
                      {stateWord(c.state)}, priority {c.priority}, provider{' '}
                      <Link href={`${base}/p/${c.counterpartProjectId}`}>
                        {c.counterpartProjectName}
                      </Link>
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          {asProvider.length > 0 && (
            <Section id="queue-h" title="Requests from other teams" count={asProvider.length}>
              <div className="px-4 py-3">
                <CapabilityQueueSection tenantId={tenantId} projectId={projectId} bare />
              </div>
            </Section>
          )}

          {showTimeline && (
            <Section id="timeline-h" title="Timeline">
              <p className="m-0 border-b px-4 py-2 text-muted-foreground">
                {timeline.items[0] && !olderThan
                  ? `Last change ${ago(timeline.items[0].at)}`
                  : 'Older changes'}
              </p>
              {timeline.items.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">Nothing older.</p>
              ) : (
                <ol className="m-0 list-none divide-y p-0">
                  {timeline.items.map((i) => (
                    <li key={i.id} className="flex flex-wrap gap-x-3 gap-y-0.5 px-4 py-2">
                      <span className="text-muted-foreground">
                        <span className="tabular-nums">{when(i.at)}</span>
                      </span>
                      <span className="min-w-52 flex-1">
                        {i.actorType === 'human' ? personLabel(i.actorId, people) : i.actorType}:{' '}
                        {i.summary}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {(timeline.nextCursor || olderThan) && (
                <p className="m-0 flex flex-wrap gap-x-4 border-t px-4 py-2">
                  {timeline.nextCursor && (
                    <Link
                      href={`${here}?tab=activity&timeline=${encodeURIComponent(timeline.nextCursor)}#timeline-h`}
                    >
                      Load older
                    </Link>
                  )}
                  {olderThan && (
                    <Link href={`${here}?tab=activity#timeline-h`}>Back to newest</Link>
                  )}
                </p>
              )}
            </Section>
          )}
        </div>
      )}
    </>
  );
}
