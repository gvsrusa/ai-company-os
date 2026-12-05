import Link from 'next/link';
import { Map as MapIcon } from 'lucide-react';
import {
  AgentList,
  AgentRun,
  ApplicationPage,
  ApprovalList,
  ApprovalRequestList,
  CompanyPage,
  ModelEndpointList,
  DeploymentTrace,
  ExecutionPolicy,
  ObjectiveList,
  ProjectDashboard,
  ProjectPage,
  ProjectSpendLimit,
  ReviewerCandidates,
  TaskDetail,
  TaskPage,
  WorkQueuePage,
} from '@aicos/contracts';
import type { Metadata } from 'next';
import { label, usd } from '@/components/chrome';
import { elapsed } from '@/components/time';
import { approvalKind, type Approval } from '@/components/approvals';
import { queueKindLabel } from '@/components/attention';
import { buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { CanvasMap, type LayerItem } from '@/components/map/canvas-map';
import {
  NODE_KEY,
  layoutMap,
  resolveKey,
  type MapInput,
  type Status,
  type TaskState,
} from '@/components/map/layout';
import { api } from '@/server/api';
import { loadPeople, loadTenant, must } from '@/server/data';
import {
  limitLow,
  limitUsedUp,
  paidRoutes,
  plural,
  runSeconds,
  runStatus,
  shortTime,
} from '@/components/map/format';
import { Inspector, monthSpend, type MapData } from './inspector';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Map' };

export const dynamic = 'force-dynamic';

/** The most executed approvals the map reads (the list endpoint's maximum page). */
const EXECUTED_LIMIT = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "2 work reviews, 2 contract changes". */
function approvalSummary(list: Approval[], none: string) {
  if (!list.length) return none;
  const by = new Map<string, number>();
  for (const a of list) by.set(approvalKind(a), (by.get(approvalKind(a)) ?? 0) + 1);
  return [...by].map(([k, n]) => `${n} ${k.toLowerCase()}${n === 1 ? '' : 's'}`).join(', ');
}

/**
 * The company as a map (docs/design/canvas-map.md, ADR-0215). Every fact comes from existing
 * endpoints; the selected node is `?node=` and its details render on the server.
 */
export default async function MapPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ company?: string; project?: string; node?: string; runs?: string }>;
}) {
  const { tenantId } = await params;
  const sp = await searchParams;
  const t = encodeURIComponent(tenantId);
  const T = { tenantId };
  const base = `/t/${tenantId}`;
  const [tenant, companies, people, approvals, reviewers] = await Promise.all([
    loadTenant(tenantId),
    api(CompanyPage, `/v1/tenants/${t}/companies?limit=50`).then(must),
    loadPeople(tenantId),
    api(ApprovalList, `/v1/tenants/${t}/approvals`, T).then(must),
    api(ReviewerCandidates, `/v1/tenants/${t}/reviewer-candidates`).then((r) =>
      r.ok ? r.data.items.map((x) => x.userId) : null,
    ),
  ]);
  const askedCompany = sp.company && UUID.test(sp.company) ? sp.company : undefined;
  const company = companies.items.find((c) => c.id === askedCompany) ?? companies.items[0] ?? null;

  if (!company)
    return (
      <>
        <nav aria-label="Breadcrumb" className="crumbs">
          <Link href={base}>{tenant.name}</Link>
          <span aria-hidden="true">›</span>
          <span aria-current="page">Map</span>
        </nav>
        <Empty className="py-16">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MapIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>
              <h1 className="m-0 text-base font-medium">Nothing to map yet</h1>
            </EmptyTitle>
            <EmptyDescription>
              The map shows a company, its project, team and work. {tenant.name} has no company yet.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Link href={base} className={buttonVariants({ variant: 'outline' })}>
              Go to the organization home
            </Link>
          </EmptyContent>
        </Empty>
      </>
    );

  const c = encodeURIComponent(company.id);
  const [projects, objectives, agents, policy, queue, executed, endpoints] = await Promise.all([
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, T).then(must),
    api(ObjectiveList, `/v1/companies/${c}/objectives`, T).then(must),
    api(AgentList, `/v1/companies/${c}/agents`, T).then(must),
    api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, T).then(must),
    api(WorkQueuePage, `/v1/tenants/${t}/work-queue?company=${c}&limit=25`).then(must),
    // Optional: executed gated actions, newest first (ADR-0216). Same readers as the list above.
    api(
      ApprovalRequestList,
      `/v1/companies/${c}/approval-requests?status=executed&limit=${EXECUTED_LIMIT}`,
      T,
    ).then((r) => (r.ok ? r.data.items : null)),
    // Optional: which model routes cost money (for the spend-limit warning; the API decides).
    api(ModelEndpointList, `/v1/companies/${c}/model-endpoints`, T).then((r) =>
      r.ok ? r.data.items : null,
    ),
  ]);
  const askedProject = sp.project && UUID.test(sp.project) ? sp.project : undefined;
  const project =
    projects.items.find((p) => p.id === askedProject) ??
    projects.items.find((p) => p.status === 'active') ??
    projects.items[0] ??
    null;
  const p = project ? encodeURIComponent(project.id) : '';
  const [dash, active, accepted, spend, apps, traces] = await Promise.all([
    project ? api(ProjectDashboard, `/v1/projects/${p}/dashboard`, T).then(must) : null,
    project ? api(TaskPage, `/v1/projects/${p}/tasks?view=active&limit=100`, T).then(must) : null,
    project
      ? api(TaskPage, `/v1/projects/${p}/tasks?view=finished&state=accepted&limit=3`, T).then(must)
      : null,
    // Optional: members may not read the spend limit; the map then leaves it out.
    project
      ? api(ProjectSpendLimit, `/v1/projects/${p}/spend-limit`, T).then((r) =>
          r.ok ? r.data : null,
        )
      : null,
    api(
      ApplicationPage,
      `/v1/companies/${c}/applications?limit=50${project ? `&project=${p}` : ''}`,
      T,
    ).then(must),
    // A production check item names a deployment; its trace says which application it is.
    Promise.all(
      queue.items
        .filter((i) => i.record.type === 'deployment')
        .slice(0, 5)
        .map((i) =>
          api(DeploymentTrace, `/v1/deployments/${encodeURIComponent(i.record.id)}/trace`, T).then(
            (r) => (r.ok ? { item: i, applicationId: r.data.deployment.applicationId } : null),
          ),
        ),
    ),
  ]);

  // ---------------------------------------------------------------- facts for the map
  const objective = project?.objectiveId
    ? (objectives.items.find((o) => o.id === project.objectiveId) ?? null)
    : null;
  const allowed = new Set(policy.allowedModelRoutes);
  const runs = dash?.recentRuns ?? [];
  const companyApprovals = approvals.items.filter((a) => a.companyId === company.id);
  const forYou = companyApprovals.filter((a) => a.canDecide);
  const forOthers = companyApprovals.filter((a) => !a.canDecide);
  const tasks = [...(active?.items ?? []), ...(accepted?.items ?? [])];
  const agentName = new Map(agents.items.map((a) => [a.id, a.name]));
  const reviewSince = new Map((dash?.pendingReviews ?? []).map((r) => [r.id, r.since]));
  const members = people.members.filter((m) => m.state === 'active');
  const latest = runs[0] ?? null;
  const lastExecuted =
    executed?.reduce<string | null>(
      (m, a) => (a.execution && (!m || a.execution.at > m) ? a.execution.at : m),
      null,
    ) ?? null;

  /**
   * The agent's allowed routes that cost money, as the run start counts them (ADR-0216). When the
   * endpoints cannot be read every `openai-compatible` route counts as paid (the cautious answer).
   */
  const paidAllowed = (a: (typeof agents.items)[number]) => {
    const routes = a.modelRoutes.filter((r) => allowed.has(r));
    return endpoints
      ? paidRoutes(routes, endpoints)
      : routes.filter((r) => r.startsWith('openai-compatible:'));
  };
  const usedUp = limitUsedUp(spend);
  /** Why an AI employee cannot run now, or null when it can. */
  const cannotRun = (a: (typeof agents.items)[number]) =>
    a.status === 'paused'
      ? 'Paused'
      : !a.modelRoutes.some((r) => allowed.has(r))
        ? 'Model not allowed'
        : usedUp && paidAllowed(a).length > 0
          ? 'Monthly limit used up'
          : null;
  const agentStatus = (a: (typeof agents.items)[number]): Status => {
    if (cannotRun(a)) return { tone: 'fail', word: "Can't run" };
    const live = runs.find(
      (r) => r.agentId === a.id && (r.state === 'running' || r.state === 'queued'),
    );
    return live ? { tone: 'none', word: 'Running' } : { tone: 'idle', word: 'Idle' };
  };
  const taskStatus = (x: (typeof tasks)[number]): Status | null => {
    switch (x.state) {
      case 'in_review':
        return {
          tone: 'wait',
          word: `Waiting for review, ${elapsed(reviewSince.get(x.id) ?? x.updatedAt)}`,
        };
      case 'running':
        return { tone: 'none', word: 'Running' };
      case 'ready':
        return { tone: 'none', word: 'Ready' };
      case 'failed':
        return { tone: 'fail', word: 'Failed' };
      case 'blocked':
        return { tone: 'none', word: 'Blocked' };
      case 'accepted':
        return { tone: 'ok', word: 'Accepted' };
      default:
        return null;
    }
  };
  const appStatus = (id: string, lifecycle: string): { status: Status | null; detail: string } => {
    const failing = traces.find((x) => x?.applicationId === id);
    if (failing)
      return {
        status: { tone: 'fail', word: queueKindLabel(failing.item) },
        detail: `Needs you, ${elapsed(failing.item.waitingSince)}`,
      };
    const waiting = companyApprovals.filter((a) => a.subject.applicationId === id);
    if (waiting.length)
      return {
        status: { tone: 'wait', word: 'Waiting for approval' },
        detail: approvalSummary(waiting, ''),
      };
    return { status: null, detail: label(lifecycle) };
  };

  const input: MapInput = {
    company: {
      name: company.name,
      status: { tone: company.status === 'active' ? 'ok' : 'none', word: label(company.status) },
    },
    objective: objective
      ? {
          title: objective.title,
          detail: `${label(objective.status)}, ${objective.targetDate ? `target ${objective.targetDate}` : 'no target date'}`,
        }
      : null,
    project: project
      ? {
          name: project.name,
          detail: `${label(project.status)}, ${plural(active?.items.length ?? 0, 'active task')}`,
          // The month the hard limit is enforced in (ledger, UTC month), when it can be read.
          meta: spend
            ? monthSpend(spend).short
            : dash
              ? `${usd(dash.usage.costMicros)} spent since the project started`
              : null,
          status: usedUp
            ? { tone: 'fail', word: 'Monthly limit used up' }
            : limitLow(spend, policy.maxCostMicros)
              ? { tone: 'wait', word: 'Monthly limit nearly used' }
              : null,
        }
      : null,
    applications: apps.items.map((a) => ({
      id: a.id,
      name: a.name,
      ...appStatus(a.id, a.lifecycleState),
    })),
    people: members.map((m) => ({
      id: m.userId,
      name: m.displayName,
      detail: [
        label(m.role),
        m.userId === people.me.id ? 'you' : null,
        reviewers?.includes(m.userId) ? 'may review work' : null,
      ]
        .filter(Boolean)
        .join(', '),
    })),
    agents: agents.items
      .filter((a) => a.status !== 'retired')
      .map((a) => {
        const mine = runs.filter((r) => r.agentId === a.id);
        const ok = mine.filter((r) => r.outcome === 'completed_unverified').length;
        return {
          id: a.id,
          name: a.name,
          role: a.roleTitle,
          model: a.modelRoute,
          status: agentStatus(a),
          detail: [
            cannotRun(a),
            // The project's last 20 runs; the inspector reads the agent's whole history.
            `${plural(mine.length, 'recent run')}${project ? ` in ${project.name}` : ''}${mine.length ? `, ${ok} succeeded` : ''}`,
          ]
            .filter(Boolean)
            .join(', '),
        };
      }),
    tasks: tasks.map((x) => ({
      id: x.id,
      title: x.title,
      state: x.state as TaskState,
      kind:
        x.state === 'proposed'
          ? 'Proposed'
          : x.state === 'accepted'
            ? 'Task'
            : `Task, version ${x.version}`,
      status: taskStatus(x),
      detail:
        x.state === 'accepted'
          ? `Accepted ${shortTime(x.updatedAt)}`
          : x.assigneeAgentId && x.state !== 'proposed'
            ? `Held by ${agentName.get(x.assigneeAgentId) ?? 'a former AI employee'}`
            : null,
      agentId: x.assigneeAgentId,
      reviewerUserId: x.reviewerUserId,
    })),
    counts: dash?.counts.tasksByState ?? {},
    waits: (dash?.blockers ?? []).flatMap((b) =>
      b.reasons.flatMap((r) =>
        r.kind === 'dependency' ? [{ from: b.task.id, to: r.task.id }] : [],
      ),
    ),
    approvals: {
      forYou: forYou.length,
      forOthers: forOthers.length,
      forYouDetail: approvalSummary(forYou, 'Nothing waits for you'),
      forOthersDetail: approvalSummary(forOthers, 'Nothing waits for others'),
      executed: executed
        ? {
            title:
              executed.length >= EXECUTED_LIMIT ? `${EXECUTED_LIMIT}+` : String(executed.length),
            detail: lastExecuted ? `Latest ${shortTime(lastExecuted)}` : 'Nothing executed yet',
          }
        : null,
    },
    latestRun: latest
      ? {
          id: latest.id,
          when: shortTime(latest.createdAt),
          title: `${latest.agentName}'s latest run`,
          status: runStatus(
            latest,
            tasks.some((x) => x.id === latest.taskId && x.state === 'in_review'),
          ),
          meta: [
            runSeconds(latest) !== null ? `${runSeconds(latest)} s` : null,
            `${(latest.usage.promptTokens + latest.usage.completionTokens).toLocaleString('en')} tokens`,
            usd(latest.usage.costMicros),
          ]
            .filter(Boolean)
            .join(', '),
          agentId: latest.agentId,
          taskId: latest.taskId,
        }
      : null,
    links: {
      tasks: project ? `${base}/p/${project.id}?tab=tasks` : null,
      hire: `${base}/c/${company.id}/agents`,
    },
  };
  const layout = layoutMap(input);

  // ---------------------------------------------------------------- selection
  const asked = sp.node && NODE_KEY.test(sp.node) ? sp.node : 'company';
  const drawn = (k: string) =>
    layout.nodes.some((n) => n.selectable && n.key === k) || layout.frames.some((f) => f.key === k);
  // A task or run that is not drawn (cancelled, older) still opens: the inspector reads it by id.
  const selected =
    drawn(resolveKey(layout, asked)) || /^(task|run):/.test(asked) ? asked : 'company';
  // What the map's region calls a selection it does not draw.
  let offMap: string | null = null;
  if (!drawn(resolveKey(layout, selected))) {
    const [kind, id = ''] = selected.split(':');
    const res =
      kind === 'task'
        ? await api(TaskDetail, `/v1/tasks/${encodeURIComponent(id)}`, T)
        : await api(AgentRun, `/v1/agent-runs/${encodeURIComponent(id)}`, T);
    offMap = !res.ok
      ? `nothing (this ${kind} was not found or is not visible to you)`
      : 'task' in res.data
        ? `${res.data.task.title} (not drawn on the map)`
        : `${res.data.agentName}'s run (not drawn on the map)`;
  }
  const query = new URLSearchParams();
  if (askedCompany) query.set('company', company.id);
  if (askedProject && project) query.set('project', project.id);
  const prefix = `${base}/map?${query.size ? `${query}&` : ''}node=`;

  // Layers: the map's tree in reading order (Applications, Team, Work, Approvals).
  const of = (frame: string) =>
    layout.nodes
      .filter((n) => n.frame === frame && n.selectable)
      .map((n) => ({ key: n.key, text: n.title + (n.copies > 1 ? ` (${n.copies} copies)` : '') }));
  const layers: LayerItem[] = [
    {
      key: 'company',
      text: company.name,
      children: [
        ...(objective ? [{ key: 'objective', text: objective.title }] : []),
        ...(project
          ? [
              {
                key: 'project',
                text: project.name,
                children: [
                  { key: null, text: 'Applications', children: of('apps') },
                  { key: 'team', text: 'Team', children: of('team') },
                  { key: 'work', text: 'Work', children: of('work') },
                  ...(latest
                    ? [{ key: `run:${latest.id}`, text: `${latest.agentName}'s latest run` }]
                    : []),
                  { key: 'approvals', text: 'Approvals' },
                ],
              },
            ]
          : [
              { key: 'team', text: 'Team', children: of('team') },
              { key: 'approvals', text: 'Approvals' },
            ]),
      ],
    },
  ];

  const data: MapData = {
    tenantId,
    base,
    prefix,
    me: people.me,
    members: people.members,
    reviewers,
    company,
    companies: companies.items,
    project,
    objective,
    dash,
    tasks,
    agents: agents.items,
    policy,
    queue: queue.items,
    approvals: companyApprovals,
    apps: apps.items,
    appItems: traces.filter((x) => x !== null),
    spend,
    executed,
    executedCapped: (executed?.length ?? 0) >= EXECUTED_LIMIT,
    role: tenant.role,
    cannotRun,
    paidAllowed,
    // An opaque API cursor for the selected AI employee's older runs; the API checks it.
    runsCursor:
      selected.startsWith('agent:') && typeof sp.runs === 'string' && sp.runs.length <= 512
        ? sp.runs
        : null,
    agentStatus,
  };

  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`${base}/c/${company.id}`}>{company.name}</Link>
        <span aria-hidden="true">›</span>
        <span aria-current="page">Map</span>
      </nav>
      <CanvasMap
        layout={layout}
        selected={selected}
        offMap={offMap}
        prefix={prefix}
        layers={layers}
        companies={
          companies.items.length > 1
            ? companies.items.map((x) => ({
                id: x.id,
                name: x.name,
                href: `${base}/map?company=${x.id}`,
                current: x.id === company.id,
              }))
            : []
        }
      >
        <Inspector data={data} node={selected} />
      </CanvasMap>
    </>
  );
}
