import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  CodingSetup,
  CodingSetupActionKind,
  CodingSetupRecovery,
  CodingSetupStep,
  CodingSetupSubject,
  ProjectNextTaskReadiness,
  RunPreview,
  RunnableBlockers,
  RunnableWork,
} from '@aicos/contracts';
import { can, type Action } from '@aicos/authz';
import { DomainError, ROLES, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import { CODING_REPOSITORY_CODES } from '../runtime/coding-readiness.js';
import { BlockerImpactService } from './blocker-impact.service.js';
import { firstOpenDependency } from '../common/dependencies.js';
import { resolveSource, type ResolvedSource } from '../runtime/file-start.js';
import {
  eligibleReviewers,
  taskReviewBasis,
  unavailableReviewers,
} from '../common/review-authority.js';

type Step = z.infer<typeof CodingSetupStep>;
type Recovery = z.infer<typeof CodingSetupRecovery>;
type Subject = z.infer<typeof CodingSetupSubject>;
type Kind = z.infer<typeof CodingSetupActionKind>;
type Preview = z.infer<typeof RunPreview>;
type ReadinessCode = Preview['reasons'][number]['code'];

/** The tool that changes code in the task's repository; a coding run is one that has it. */
export const CODING_TOOL = 'workspace_write';

/** The permission each next action needs, as its endpoint enforces it. */
const NEEDS: Record<Kind, Action> = {
  register_application: 'catalog.write',
  register_repository: 'catalog.write',
  verify_repository: 'catalog.write',
  connect_github: 'integration.manage',
  configure_employee: 'agent.manage',
  edit_policy: 'policy.manage',
  create_task: 'task.write',
  prepare_task: 'task.write',
  start_run: 'run.start',
  inspect_run: 'project.read',
  review_task: 'task.review',
  reassign_reviewer: 'task.write',
  raise_spend_limit: 'policy.manage',
  choose_task: 'run.start',
  // ADR-0133: the task transition endpoint's permission (failed → ready).
  retry_task: 'task.review',
};
/** ADR-0098: bounds of the pair search: tasks considered, and previews run, per checklist read. */
const MAX_TASKS = 5;
const MAX_PREVIEWS = 8;
const MAX_ALTERNATIVES = 20;
/**
 * Preview blockers that belong to the task, whichever employee runs it. ADR-0165: so do its
 * repository's coding blockers (every candidate employee has the coding tool).
 */
const TASK_BLOCKERS = new Set<ReadinessCode>([
  'task_not_ready',
  'dependency_open',
  ...CODING_REPOSITORY_CODES,
]);
/** Preview blockers that belong to the employee, whichever of the project's tasks it runs. */
const AGENT_BLOCKERS = new Set<ReadinessCode>([
  'agent_paused',
  'agent_retired',
  'no_model_route',
  'pools_disabled',
  'pool_revoked',
  'pool_offline',
  'pool_worker_outdated',
  'pool_paid_route_capped',
  'pool_paid_route_unbounded',
  'spend_limit_exhausted',
]);
const plural: Record<Role, string> = {
  owner: 'owners',
  admin: 'admins',
  member: 'members',
  auditor: 'auditors',
};
/** "Owners and admins", "Owners, admins and members". */
function who(action: Action): string {
  const r = ROLES.filter((x) => can(x, action)).map((x) => plural[x]);
  const s = r.length > 1 ? `${r.slice(0, -1).join(', ')} and ${r.at(-1)}` : (r[0] ?? 'nobody');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const words = (s: string) => s.replace(/_/g, ' ');

/**
 * ADR-0106: where a pair scan stopped, so "Check more pairs" continues it. Signed by the cursor
 * codec and bound to tenant, project and requested task (`scanScope`). `fp` fingerprints the
 * ordered candidate pairs and the facts their order rests on (the policy version); `next` is the
 * index of the first pair not yet judged; `best` the blocked pair with fewest blockers.
 *
 * ADR-0182: `skip` names each employee an employee blocker ruled out with `i`, the index of the
 * pair whose preview did; a continuation re-previews that pair before it relies on the skip (a
 * pool may have come online since). `redo` are employees whose blocker cleared: their pairs from
 * `i` up to `upto` (the earlier `next`) are judged again; other pairs below `upto` were judged.
 */
interface ScanSkip {
  a: string;
  i: number;
}
interface ScanPosition {
  v: 2;
  fp: string;
  next: number;
  checked: number;
  skip: ScanSkip[];
  redo: ScanSkip[];
  upto: number;
  best: { t: string; a: string; b: number } | null;
  /** ADR-0187: a scan of the project's Next task: the chosen task and the choice's version. */
  nt?: string;
  nv?: number;
}
/** ADR-0187: a position that matches no sequence, so the scan restarts from the first pair. */
const RESTART: ScanPosition = {
  v: 2,
  fp: '',
  next: 0,
  checked: 0,
  skip: [],
  redo: [],
  upto: 0,
  best: null,
};
const scanScope = (scope: TenantScope, projectId: string, requested: string | undefined) =>
  `coding-setup-pairs\n${scope.tenantId}\n${projectId}\n${requested ?? '-'}`;
/**
 * ADR-0187: the checklist following the project's Next task, and the Next task's own employee
 * check, each scan in a scope bound to the reader and project; the chosen task and the choice's
 * version are in the signed position, so a changed choice restarts rather than refuses.
 */
const followScope = (scope: TenantScope, projectId: string) =>
  `coding-setup-next-task\n${scope.tenantId}\n${projectId}\n${scope.userId}`;
const nextTaskScope = (scope: TenantScope, projectId: string) =>
  `next-task-employees\n${scope.tenantId}\n${projectId}\n${scope.userId}`;
/** ADR-0152: "Find runnable work" scans in a scope of its own (no checklist cursor fits). */
const runnableScope = (scope: TenantScope, projectId: string) =>
  `runnable-work\n${scope.tenantId}\n${projectId}`;
/** ADR-0165: "Find runnable blockers" scans in a scope of its own (tenant and company). */
const blockersScope = (scope: TenantScope, companyId: string) =>
  `runnable-blockers\n${scope.tenantId}\n${companyId}`;
const invalidScan = () => new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
const isIndex = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const isSkips = (v: unknown): v is ScanSkip[] =>
  Array.isArray(v) &&
  v.every(
    (x: unknown) =>
      typeof x === 'object' &&
      x !== null &&
      typeof (x as ScanSkip).a === 'string' &&
      isIndex((x as ScanSkip).i),
  );
function scanPosition(v: unknown): ScanPosition {
  const o = v as Partial<Omit<ScanPosition, 'v'>> & { v?: unknown };
  if (
    typeof o !== 'object' ||
    o === null ||
    typeof o.fp !== 'string' ||
    !isIndex(o.next) ||
    !isIndex(o.checked) ||
    !(
      o.best === null ||
      (typeof o.best === 'object' &&
        typeof o.best.t === 'string' &&
        typeof o.best.a === 'string' &&
        isIndex(o.best.b))
    )
  )
    throw invalidScan();
  // A position signed before ADR-0182 carries skips it cannot revalidate: it restarts the scan.
  if (o.v === 1 && Array.isArray(o.skip))
    return { v: 2, fp: '', next: 0, checked: 0, skip: [], redo: [], upto: 0, best: null };
  if (o.v !== 2 || !isSkips(o.skip) || !isSkips(o.redo) || !isIndex(o.upto)) throw invalidScan();
  if ((o.nt !== undefined && typeof o.nt !== 'string') || (o.nv !== undefined && !isIndex(o.nv)))
    throw invalidScan();
  return o as ScanPosition;
}

/**
 * Guide an existing product to its first coding run (RUN-013): the prerequisites, in order, each
 * judged only on the records that exist now (application, repository and its verification,
 * GitHub connection, AI employee, execution policy, a ready task) and finally the run preview
 * itself, which runs the very checks a run start makes. Nothing is assumed or stored, so the
 * checklist resumes wherever the records are. The employee, task and preview steps are judged
 * on one concrete pair found by a bounded preview search (ADR-0098, `findPair`).
 */
@Injectable()
export class CodingSetupService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(BlockerImpactService) private readonly impact: BlockerImpactService,
  ) {}

  async project(
    scope: TenantScope,
    role: Role,
    projectId: string,
    /** ADR-0098: check this task (one of the project's open tasks with a repository) instead. */
    requestedTaskId?: string,
    /** ADR-0106: continue the pair scan from this signed position ("Check more pairs"). */
    cursor?: string,
    /** ADR-0187: look for other work: scan every ready task instead of following the Next task. */
    scanAll = false,
  ): Promise<z.infer<typeof CodingSetup>> {
    const r = await withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw new DomainError('not_found', 'The requested resource was not found.');
      const apps = await trx
        .selectFrom('applications')
        .select(['id', 'name'])
        .where('owning_project_id', '=', projectId)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const repos = apps.length
        ? await trx
            .selectFrom('repositories')
            .select([
              'id',
              'application_id',
              'provider',
              'owner_name',
              'repo_name',
              'verification_status',
              'observed_at',
              'connection_id',
            ])
            .where(
              'application_id',
              'in',
              apps.map((a) => a.id),
            )
            .orderBy('created_at')
            .orderBy('id')
            .execute()
        : [];
      const connIds = repos.flatMap((x) => (x.connection_id ? [x.connection_id] : []));
      const conns = connIds.length
        ? await trx
            .selectFrom('connections')
            .select([
              'id',
              'provider',
              'display_name',
              'account_login',
              'status',
              'last_verified_at',
              'last_error',
            ])
            .where('id', 'in', connIds)
            .execute()
        : [];
      const agents = await trx
        .selectFrom('agents')
        .select(['id', 'name', 'status', 'allowed_tools', 'model_routes'])
        .where('company_id', '=', project.company_id)
        .where('status', '!=', 'retired')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const tasks = await trx
        .selectFrom('tasks')
        .select(['id', 'title', 'state', 'repository_id', 'assignee_agent_id'])
        .where('project_id', '=', projectId)
        .where('state', 'not in', ['accepted', 'cancelled'])
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const first = await trx
        .selectFrom('agent_runs')
        .select(['id', 'task_id', 'ended_at', 'created_at'])
        .where('project_id', '=', projectId)
        .where('state', '=', 'succeeded')
        .where((eb) => eb(eb.val(CODING_TOOL), '=', eb.fn.any('effective_tools')))
        .orderBy('ended_at')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      const delivery = await this.delivery(trx, scope, projectId);
      // ADR-0187: the project's Next task (ADR-0182), read with the rest; a cleared one is none.
      const choice = await trx
        .selectFrom('project_next_tasks')
        .select(['task_id', 'version'])
        .where('project_id', '=', projectId)
        .where('task_id', 'is not', null)
        .executeTakeFirst();
      return { project, apps, repos, conns, agents, tasks, first, delivery, choice };
    });
    const { project, apps, repos, conns, agents, tasks, first, delivery, choice } = r;
    const companyId = project.company_id;
    const policy = await this.runtime.getPolicy(scope, companyId);

    const company: Subject = { type: 'company', id: companyId };
    const action = (kind: Kind, label: string, target: Subject): Step['nextAction'] => {
      const permitted = can(role, NEEDS[kind]);
      return {
        kind,
        label: permitted ? label : `${who(NEEDS[kind])} can: ${label.toLowerCase()}`,
        permitted,
        target,
      };
    };
    const step = (
      key: Step['key'],
      title: string,
      s: Pick<Step, 'state' | 'evidence'> & Partial<Step>,
    ): Step => ({
      key,
      title,
      observedAt: null,
      subject: null,
      links: [],
      nextAction: null,
      ...s,
    });
    const waiting = (key: Step['key'], title: string, evidence: string) =>
      step(key, title, { state: 'waiting', evidence });
    const steps: Step[] = [];

    // 1.–4. application, repository, its verification, its connection. ADR-0114: once a task is
    // chosen, found by the pair scan, offered as the ready task or has the coding run followed,
    // they describe that task's own repository (`repositorySteps` below); before any task, the
    // project's best repository (verified on an active connection first).
    const repoName = (x: (typeof repos)[number]) => `${x.owner_name}/${x.repo_name}`;
    const repoSubject = (x: (typeof repos)[number]): Subject => ({
      type: 'repository',
      id: x.id,
      applicationId: x.application_id,
    });
    const connOf = (x: (typeof repos)[number]) => conns.find((c) => c.id === x.connection_id);
    const usable = (x: (typeof repos)[number]) => {
      const c = connOf(x);
      return x.provider === 'local_git' || (c?.provider === 'github' && c.status === 'active');
    };
    const verified = repos.filter((x) => x.verification_status === 'verified');
    const discovered = verified.find(usable) ?? verified[0] ?? repos[0];
    const repositorySteps = (
      repo: (typeof repos)[number] | undefined,
      basisTask: { id: string; title: string } | null,
    ): Step[] => {
      const out: Step[] = [];
      const app = (repo && apps.find((a) => a.id === repo.application_id)) ?? apps[0];
      const forTask = basisTask ? `"${basisTask.title}" changes ` : '';
      const taskLink = basisTask
        ? [
            {
              label: `Task: ${basisTask.title}`,
              subject: { type: 'task' as const, id: basisTask.id },
            },
          ]
        : [];
      out.push(
        app
          ? step('application', 'Application owned by this project', {
              state: 'done',
              evidence:
                `This project owns ${apps.map((a) => a.name).join(', ')}.` +
                (basisTask && repo ? ` ${forTask}${repoName(repo)} of ${app.name}.` : ''),
              subject: { type: 'application', id: app.id },
            })
          : step('application', 'Application owned by this project', {
              state: 'todo',
              evidence: 'No application names this project as its owner.',
              // ADR-0158: the project that needs it, so the form opens with it named.
              nextAction: action('register_application', 'Register an application', {
                type: 'project',
                id: projectId,
              }),
            }),
      );
      if (!app)
        out.push(
          waiting('repository_registered', 'Repository registered', 'Needs an application first.'),
        );
      else if (!repo)
        out.push(
          step('repository_registered', 'Repository registered', {
            state: 'todo',
            evidence: `No repository is registered on ${apps.map((a) => a.name).join(', ')}.`,
            nextAction: action('register_repository', 'Register a repository', {
              type: 'application',
              id: app.id,
            }),
          }),
        );
      else
        out.push(
          step('repository_registered', 'Repository registered', {
            state: 'done',
            evidence: basisTask
              ? `${forTask}${repoName(repo)}, registered on ${app.name}.${
                  repos.length > 1
                    ? ` The project has ${repos.length} repositories; these steps follow this task's.`
                    : ''
                }`
              : `${repos.map(repoName).join(', ')} ${repos.length === 1 ? 'is' : 'are'} registered.`,
            subject: repoSubject(repo),
          }),
        );
      if (!repo)
        out.push(
          waiting('repository_verified', 'Repository verified', 'Needs a registered repository.'),
        );
      else if (repo.verification_status === 'verified')
        out.push(
          step('repository_verified', 'Repository verified', {
            state: 'done',
            evidence: `${repoName(repo)} was verified with its provider.`,
            observedAt: iso(repo.observed_at),
            subject: repoSubject(repo),
          }),
        );
      else
        out.push(
          step('repository_verified', 'Repository verified', {
            state: 'todo',
            evidence:
              repo.verification_status === 'unverified'
                ? `${repoName(repo)} has never been verified.`
                : `${repoName(repo)} is ${repo.verification_status} at its provider.`,
            observedAt: iso(repo.observed_at),
            subject: repoSubject(repo),
            links: taskLink,
            // ADR-0163: the action opens this repository's row; a local repository needs no
            // connection there.
            nextAction: action(
              'verify_repository',
              repo.provider === 'local_git' ? 'Verify local repository' : 'Verify the repository',
              repoSubject(repo),
            ),
          }),
        );
      if (!repo)
        out.push(
          waiting(
            'github_connection',
            'GitHub connection active',
            'Needs a registered repository.',
          ),
        );
      else if (repo.provider === 'local_git')
        out.push(
          step('github_connection', 'GitHub connection active', {
            state: 'not_applicable',
            evidence: `${repoName(repo)} is a local git repository; it needs no GitHub connection.`,
            subject: repoSubject(repo),
          }),
        );
      else {
        const c = connOf(repo);
        out.push(
          c && c.provider === 'github' && c.status === 'active'
            ? step('github_connection', 'GitHub connection active', {
                state: 'done',
                evidence: `${repoName(repo)} is read through ${c.display_name}${
                  c.account_login ? ` (${c.account_login})` : ''
                }, which is active.`,
                observedAt: iso(c.last_verified_at),
                subject: { type: 'connection', id: c.id },
              })
            : step('github_connection', 'GitHub connection active', {
                state: 'todo',
                evidence: c
                  ? `${repoName(repo)} uses ${c.display_name}, which is ${c.status}${
                      c.last_error ? `: ${c.last_error}` : '.'
                    }`
                  : `${repoName(repo)} has no GitHub connection yet; verifying it through one sets it.`,
                observedAt: iso(c?.last_verified_at ?? null),
                subject: c ? { type: 'connection', id: c.id } : null,
                links: [{ label: `Repository ${repoName(repo)}`, subject: repoSubject(repo) }],
                nextAction: action('connect_github', 'Connect GitHub', company),
              }),
        );
      }
      return out;
    };

    // 5.–8. an AI employee that can change code, a policy that lets them, a ready task with the
    // repository, and the run preview — judged on one concrete pair (ADR-0098). The pair is found
    // by running the authoritative preview over a bounded set of ready tasks and same-company
    // employees, so one blocked dependency or one offline pool does not hide a pair that can start.
    const coders = agents.filter(
      (a) => a.allowed_tools.includes(CODING_TOOL) && a.model_routes.length > 0,
    );
    const activeCoders = coders.filter((a) => a.status === 'active');
    const policyAllows = (a: (typeof agents)[number]) =>
      policy.allowedTools.includes(CODING_TOOL) &&
      (policy.routing === 'ordered'
        ? policy.allowedModelRoutes.includes(a.model_routes[0] ?? '')
        : a.model_routes.some((m) => policy.allowedModelRoutes.includes(m)));
    const assigned = new Set(
      tasks.flatMap((t) => (t.assignee_agent_id ? [t.assignee_agent_id] : [])),
    );
    // Once a coding run has started, steps 7–8 are judged on the run that did (ADR-0094): what
    // matters next is its result and its review, not whether another task is ready now. ADR-0108:
    // that is the open attempt the delivery steps follow (the focus task's run). Before
    // activation, when every coding run so far belongs to a cancelled task there is no open
    // attempt: the pair scan resumes, and the first run stays visible as history.
    const firstRun = delivery.firstCodingRun;
    const rescanning = !delivery.activation && firstRun !== undefined && delivery.focus === null;
    const started = rescanning
      ? undefined
      : delivery.activation || !delivery.focus || delivery.focus.task.id === firstRun?.taskId
        ? firstRun
        : (delivery.focus.latest ?? firstRun);
    const repoIds = new Set(repos.map((x) => x.id));
    const withRepo = tasks.filter((t) => t.repository_id && repoIds.has(t.repository_id));
    // ADR-0165: a coding run prepares a working copy only from a verified GitHub repository read
    // through an active GitHub connection; such tasks are scanned first.
    const goodRepo = new Set(
      verified.filter((x) => x.provider === 'github' && usable(x)).map((x) => x.id),
    );
    const ready = withRepo.filter((t) => t.state === 'ready');
    const requested = requestedTaskId ? withRepo.find((t) => t.id === requestedTaskId) : undefined;
    if (requestedTaskId && !requested)
      throw new DomainError(
        'not_found',
        'The task was not found among this project’s open tasks that name one of its repositories.',
      );
    // ADR-0187: before a delivery attempt is underway, the project's Next task is what steps 1–8
    // judge, unless another task was asked for or the caller looks for other work. A chosen task
    // naming no repository of the project cannot be judged by a coding preview: the scan runs.
    const chosen = choice?.task_id ? tasks.find((t) => t.id === choice.task_id) : undefined;
    const chosenCoding = chosen ? withRepo.find((t) => t.id === chosen.id) : undefined;
    const follow = !started && !requested && !scanAll ? chosenCoding : undefined;
    const nextTaskView: z.infer<typeof CodingSetup>['nextTask'] =
      chosen && choice
        ? {
            taskId: chosen.id,
            title: chosen.title,
            version: choice.version,
            followed: follow !== undefined,
            notFollowed: follow
              ? null
              : started
                ? 'delivery'
                : requested
                  ? 'requested'
                  : !chosenCoding
                    ? // ADR-0191: a task naming another project's repository is not repository-free.
                      chosen.repository_id
                      ? 'repository_outside_project'
                      : 'not_coding'
                    : 'other_work',
          }
        : null;
    // ADR-0106: once the project is visible, a cursor from another tenant, project or task
    // (or an altered one) is refused before any preview runs. ADR-0187: a following scan's
    // cursor is bound to the reader too; one of the other kind (the choice was made, changed or
    // cleared since it was signed), or for an earlier choice, restarts the scan.
    const plainScope = scanScope(scope, projectId, requested?.id);
    const resume = cursor
      ? this.openScan(
          cursor,
          follow ? followScope(scope, projectId) : plainScope,
          requested ? null : follow ? plainScope : followScope(scope, projectId),
          follow && choice ? { t: follow.id, v: choice.version } : null,
        )
      : null;

    const search =
      !started && repos.length > 0 && activeCoders.length
        ? await this.findPair(
            scope,
            requested
              ? [requested]
              : follow
                ? [follow]
                : [
                    ...ready.filter((t) => goodRepo.has(t.repository_id ?? '')),
                    ...ready.filter((t) => !goodRepo.has(t.repository_id ?? '')),
                  ],
            (t) => [
              // The task's assignee first, then employees the policy allows, then the rest.
              ...activeCoders.filter((a) => a.id === t.assignee_agent_id),
              ...activeCoders.filter((a) => a.id !== t.assignee_agent_id && policyAllows(a)),
              ...activeCoders.filter((a) => a.id !== t.assignee_agent_id && !policyAllows(a)),
            ],
            resume,
            false,
            `policy v${policy.version}`,
          )
        : null;
    const pair = search?.pair ?? null;

    const agent =
      pair?.agent ??
      activeCoders.find((a) => policyAllows(a) && assigned.has(a.id)) ??
      activeCoders.find(policyAllows) ??
      activeCoders[0];
    const task =
      pair?.task ??
      follow ??
      ready.find((t) => goodRepo.has(t.repository_id ?? '') && t.assignee_agent_id === agent?.id) ??
      ready.find((t) => goodRepo.has(t.repository_id ?? '')) ??
      ready[0];
    // ADR-0114: the task steps 1–4 follow: the run followed, the task asked for, the pair found
    // (after "Check more pairs" or a cancelled attempt too) or the ready task offered.
    const repoById = (id: string | null | undefined) => repos.find((x) => x.id === id);
    const basis: {
      source: 'requested' | 'next_task' | 'pair' | 'ready_task' | 'run' | 'project';
      task: { id: string; title: string } | null;
      repo: (typeof repos)[number] | undefined;
    } =
      started && repoById(started.taskRepositoryId)
        ? {
            source: 'run',
            task: { id: started.taskId, title: started.taskTitle },
            repo: repoById(started.taskRepositoryId),
          }
        : !started && requested
          ? { source: 'requested', task: requested, repo: repoById(requested.repository_id) }
          : !started && follow
            ? { source: 'next_task', task: follow, repo: repoById(follow.repository_id) }
            : !started && pair
              ? { source: 'pair', task: pair.task, repo: repoById(pair.task.repository_id) }
              : !started && task
                ? { source: 'ready_task', task, repo: repoById(task.repository_id) }
                : { source: 'project', task: null, repo: discovered };
    steps.push(...repositorySteps(basis.repo, basis.task));
    steps.push(
      agent
        ? step('coding_employee', 'AI employee who can change code', {
            state: 'done',
            evidence: `${agent.name} has ${CODING_TOOL} and the model route ${agent.model_routes.join(', ')}.`,
            subject: { type: 'agent', id: agent.id },
          })
        : step('coding_employee', 'AI employee who can change code', {
            state: 'todo',
            evidence: coders.length
              ? `${coders.map((a) => a.name).join(', ')} ${coders.length === 1 ? 'has' : 'have'} ${CODING_TOOL} but ${coders.length === 1 ? 'is' : 'are'} paused.`
              : `No active AI employee in this company has the ${CODING_TOOL} tool and a model route.`,
            nextAction: action(
              'configure_employee',
              coders.length ? 'Resume an AI employee' : 'Give an AI employee the workspace tools',
              company,
            ),
          }),
    );
    const policyName = policy.isDefault
      ? 'The default execution policy'
      : `Execution policy v${policy.version}`;
    if (!agent)
      steps.push(
        waiting(
          'execution_policy',
          'Execution policy allows it',
          'Needs an AI employee who can change code.',
        ),
      );
    else if (policyAllows(agent))
      steps.push(
        step('execution_policy', 'Execution policy allows it', {
          state: 'done',
          evidence: `${policyName} allows ${CODING_TOOL} and ${agent.name}'s model route.`,
          subject: company,
        }),
      );
    else
      steps.push(
        step('execution_policy', 'Execution policy allows it', {
          state: 'todo',
          evidence: !policy.allowedTools.includes(CODING_TOOL)
            ? `${policyName} does not allow ${CODING_TOOL}.`
            : `${policyName} does not allow ${
                policy.routing === 'ordered'
                  ? `${agent.name}'s preferred model route ${agent.model_routes[0]}`
                  : `any of ${agent.name}'s model routes (${agent.model_routes.join(', ')})`
              }.`,
          subject: company,
          nextAction: action('edit_policy', 'Edit the execution policy', company),
        }),
      );

    // 7. a ready task with a repository
    const taskSubject = (id: string): Subject => ({ type: 'task', id });
    const repoOfTask = (t: (typeof tasks)[number]) => {
      const x = repos.find((y) => y.id === t.repository_id);
      return x ? repoName(x) : 'its repository';
    };
    if (started)
      steps.push(
        step('ready_task', 'A ready task with the repository', {
          state: 'done',
          evidence:
            started.taskId === firstRun?.taskId
              ? `"${started.taskTitle}" was ready when its first coding run started.`
              : `"${started.taskTitle}" was ready when its coding run started. The first attempt, on "${firstRun?.taskTitle ?? 'another task'}", is ${words(firstRun?.taskState ?? 'cancelled')}.`,
          observedAt: iso(started.createdAt),
          subject: taskSubject(started.taskId),
        }),
      );
    else if (repos.length === 0)
      steps.push(
        waiting('ready_task', 'A ready task with the repository', 'Needs a registered repository.'),
      );
    else if (task && task.state === 'ready')
      steps.push(
        step('ready_task', 'A ready task with the repository', {
          state: 'done',
          evidence: `"${task.title}" is ready and changes ${repoOfTask(task)}.`,
          subject: taskSubject(task.id),
        }),
      );
    else {
      const notReady = requested ?? follow ?? withRepo[0];
      const noRepo = tasks.find((t) => t.state === 'ready' && !t.repository_id) ?? tasks[0];
      steps.push(
        step('ready_task', 'A ready task with the repository', {
          state: 'todo',
          evidence: notReady
            ? `"${notReady.title}" changes ${repoOfTask(notReady)} but is ${words(notReady.state)}.`
            : noRepo
              ? `No open task names a repository; "${noRepo.title}" has none.`
              : 'This project has no open tasks.',
          subject: notReady ? taskSubject(notReady.id) : null,
          nextAction: notReady
            ? action('prepare_task', 'Move the task to ready', taskSubject(notReady.id))
            : noRepo
              ? action('prepare_task', 'Attach the repository to a task', taskSubject(noRepo.id))
              : action('create_task', 'Create a task that names the repository', {
                  type: 'project',
                  id: projectId,
                }),
        }),
      );
    }

    // 8. the run preview: the checks a run start makes, for that task and employee
    if (started)
      steps.push(
        step('run_preview', 'Run preview is clean', {
          state: 'done',
          evidence: `The checks passed and ${started.agentName}'s coding run started on "${started.taskTitle}".`,
          observedAt: iso(started.createdAt),
          subject: { type: 'run', id: started.id },
        }),
      );
    else if (!pair || !search)
      steps.push(
        waiting(
          'run_preview',
          'Run preview is clean',
          'Needs a ready task and an AI employee who can change code.',
        ),
      );
    else {
      const { preview: p, task: t, agent: a } = pair;
      const blocking = p.reasons.filter((x) => x.blocking);
      const restarted = search.restarted
        ? ' The tasks or employees changed since the last page, so this is a fresh scan.'
        : '';
      const searched =
        restarted +
        (search.runnable
          ? search.checked > 1
            ? ` Checked ${search.checked} task and employee pairs to find one that can start.`
            : ''
          : search.complete
            ? search.candidates > 1
              ? ` None of the ${search.candidates} task and employee pairs can start now; this one has the fewest blockers.`
              : ''
            : ` Judged ${search.judged} of ${search.candidates} task and employee pairs (${search.checked} run ${
                search.checked === 1 ? 'preview' : 'previews'
              }) and none can start yet; check more pairs, or choose another task to check it.`) +
        // ADR-0187: a blocked Next task says so, and the checklist offers to look for other work.
        (follow && !search.runnable
          ? ' This is the project’s Next task; look for other work to check the other ready tasks.'
          : '');
      steps.push(
        search.runnable
          ? step('run_preview', 'Run preview is clean', {
              state: 'done',
              evidence: `${a.name} can start on "${t.title}" in ${repoOfTask(t)} with ${p.effectiveTools.join(', ')} on ${p.modelRoutes.join(', ')}.${searched}`,
              subject: taskSubject(t.id),
              nextAction: action('start_run', `Start ${a.name}'s coding run`, {
                type: 'task',
                id: t.id,
                agentId: a.id,
                ...(t.repository_id ? { repositoryId: t.repository_id } : {}),
              }),
            })
          : step('run_preview', 'Run preview is clean', {
              state: 'todo',
              evidence:
                (blocking.length
                  ? blocking.map((x) => x.message).join(' ')
                  : `A run of ${a.name} on "${t.title}" would not have ${CODING_TOOL}.`) + searched,
              subject: taskSubject(t.id),
              nextAction: await this.remedy(scope, blocking[0], {
                action,
                company,
                project: { type: 'project', id: projectId },
                task: taskSubject(t.id),
                agent: { type: 'agent', id: a.id },
                policyAllowsCoding: policy.allowedTools.includes(CODING_TOOL),
              }),
            }),
      );
    }

    const setupDone = steps.every((s) => s.state === 'done' || s.state === 'not_applicable');
    // ADR-0108: after a cancelled attempt, the next task is the runnable pair's, or the project's
    // tasks to choose from.
    const nextTask: Subject =
      search?.runnable && pair
        ? {
            type: 'task',
            id: pair.task.id,
            agentId: pair.agent.id,
            ...(pair.task.repository_id ? { repositoryId: pair.task.repository_id } : {}),
          }
        : { type: 'project', id: projectId };
    steps.push(...this.deliverySteps(role, delivery, action, step, nextTask));

    return {
      projectId,
      companyId,
      steps,
      ready: setupDone,
      firstSuccessfulRun: first
        ? {
            id: first.id,
            taskId: first.task_id,
            endedAt: (first.ended_at ?? first.created_at).toISOString(),
          }
        : null,
      activation: delivery.activation
        ? {
            taskId: delivery.activation.taskId,
            taskTitle: delivery.activation.taskTitle,
            transitionId: delivery.activation.transitionId,
            acceptedAt: delivery.activation.acceptedAt.toISOString(),
            acceptedBy: delivery.activation.acceptedBy,
            attribution: delivery.activation.hasReceipt ? 'receipt' : 'unspecified',
            runId: delivery.activation.runId,
            pullRequest: delivery.activation.pullRequest,
          }
        : null,
      pairing: search?.pair
        ? {
            outcome: search.runnable ? 'runnable' : 'blocked',
            taskId: search.pair.task.id,
            agentId: search.pair.agent.id,
            repositoryId: search.pair.task.repository_id,
            requestedTaskId: requested?.id ?? null,
            evaluated: search.evaluated,
            candidates: search.candidates,
            complete: search.complete,
            alternatives: ready
              .filter((t) => t.id !== search.pair?.task.id)
              .slice(0, MAX_ALTERNATIVES)
              .map((t) => ({ id: t.id, title: t.title })),
            checked: search.checked,
            judged: search.judged,
            continued: search.continued,
            restarted: search.restarted,
            cursor: search.next
              ? follow && choice
                ? this.cursors.seal(followScope(scope, projectId), {
                    ...search.next,
                    nt: follow.id,
                    nv: choice.version,
                  })
                : this.cursors.seal(plainScope, search.next)
              : null,
          }
        : null,
      firstCodingRun: firstRun
        ? {
            id: firstRun.id,
            taskId: firstRun.taskId,
            taskTitle: firstRun.taskTitle,
            taskState: firstRun.taskState,
            state: firstRun.state,
            createdAt: firstRun.createdAt.toISOString(),
          }
        : null,
      focusTaskId: delivery.focus?.task.id ?? null,
      rescanning,
      repositoryBasis: {
        source: basis.source,
        taskId: basis.task?.id ?? null,
        taskTitle: basis.task?.title ?? null,
        repositoryId: basis.repo?.id ?? null,
      },
      nextTask: nextTaskView,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * ADR-0187: open a pair-scan cursor signed for `own`. One signed for `other` (a scan of the
   * other kind) restarts the scan; so does a following scan's position for another chosen task
   * or choice version (`follow`). Anything else is `invalid_cursor`.
   */
  private openScan(
    token: string,
    own: string,
    other: string | null,
    follow: { t: string; v: number } | null,
  ): ScanPosition {
    let pos: ScanPosition;
    try {
      pos = scanPosition(this.cursors.open(own, token));
    } catch (e) {
      if (other === null) throw e;
      scanPosition(this.cursors.open(other, token));
      return RESTART;
    }
    if (follow && (pos.nt !== follow.t || pos.nv !== follow.v)) return RESTART;
    return pos;
  }

  /** ADR-0187: refuse a Next task cursor that is not this reader's, for this project. */
  checkNextTaskCursor(scope: TenantScope, projectId: string, cursor: string): void {
    scanPosition(this.cursors.open(nextTaskScope(scope, projectId), cursor));
  }

  /**
   * ADR-0191: the chosen task names no repository. Offered until asked; then the bounded pair
   * scan over the company's active employees with a model route (assignee, those whose routes the
   * policy allows, the rest), with no coding tool required, continued from a position signed in
   * the Next task scope (reader, project) carrying the chosen task and choice version. Its
   * fingerprint basis differs from the coding check's, so a cursor of the other check restarts.
   */
  private async repositoryFreeReadiness(
    scope: TenantScope,
    role: Role,
    projectId: string,
    task: {
      id: string;
      title: string;
      version: number;
      company_id: string;
      assignee_agent_id: string | null;
    },
    agents: { id: string; name: string; model_routes: string[] }[],
    choice: { version: number; cursor?: string; find?: boolean },
    resume: ScanPosition | null,
  ): Promise<z.infer<typeof ProjectNextTaskReadiness>> {
    const findLabel = 'Find an employee for this task';
    const empty = { searched: false, findLabel, match: null, best: null };
    if (!choice.find && !choice.cursor)
      return {
        kind: 'not_coding',
        match: null,
        best: null,
        judged: 0,
        candidates: 0,
        complete: true,
        cursor: null,
        continued: false,
        restarted: false,
        recovered: [],
        employee: empty,
      };
    const policy = await this.runtime.getPolicy(scope, task.company_id);
    const routed = agents.filter((a) => a.model_routes.length > 0);
    const routesAllowed = (a: (typeof agents)[number]) =>
      policy.routing === 'ordered'
        ? policy.allowedModelRoutes.includes(a.model_routes[0] ?? '')
        : a.model_routes.some((m) => policy.allowedModelRoutes.includes(m));
    const search = await this.findPair(
      scope,
      [task],
      (t) => [
        ...routed.filter((a) => a.id === t.assignee_agent_id),
        ...routed.filter((a) => a.id !== t.assignee_agent_id && routesAllowed(a)),
        ...routed.filter((a) => a.id !== t.assignee_agent_id && !routesAllowed(a)),
      ],
      resume,
      false,
      `repository-free policy v${policy.version}`,
      false,
    );
    const pairOf = (p: NonNullable<typeof search.pair>) => ({
      task: { id: task.id, title: task.title, version: task.version },
      agent: { id: p.agent.id, name: p.agent.name },
      workerPool: p.preview.workerPool
        ? { id: p.preview.workerPool.id, name: p.preview.workerPool.name }
        : null,
      modelRoutes: p.preview.modelRoutes,
      effectiveTools: p.preview.effectiveTools,
      limits: p.preview.limits,
      policyVersion: p.preview.policyVersion,
    });
    const scan = {
      kind: 'not_coding' as const,
      match: null,
      best: null,
      judged: search.judged,
      candidates: search.candidates,
      complete: search.complete,
      cursor: search.next
        ? this.cursors.seal(nextTaskScope(scope, projectId), {
            ...search.next,
            nt: task.id,
            nv: choice.version,
          })
        : null,
      continued: search.continued,
      restarted: search.restarted,
      recovered: search.recovered.map((a) => ({ id: a.id, name: a.name })),
    };
    const pair = search.pair;
    if (pair && search.runnable) {
      const permitted = can(role, 'run.start');
      return {
        ...scan,
        employee: {
          ...empty,
          searched: true,
          match: {
            ...pairOf(pair),
            startPermitted: permitted,
            startLabel: permitted
              ? `Open ${pair.agent.name}'s run preview`
              : `${who('run.start')} can start a run`,
          },
        },
      };
    }
    if (!pair) return { ...scan, employee: { ...empty, searched: true } };
    const action = (kind: Kind, label: string, target: Subject): Step['nextAction'] => {
      const permitted = can(role, NEEDS[kind]);
      return {
        kind,
        label: permitted ? label : `${who(NEEDS[kind])} can: ${label.toLowerCase()}`,
        permitted,
        target,
      };
    };
    const blockers = pair.preview.reasons.filter((x) => x.blocking);
    return {
      ...scan,
      employee: {
        ...empty,
        searched: true,
        best: {
          ...pairOf(pair),
          blockers,
          remedy: await this.remedy(scope, blockers[0], {
            action,
            company: { type: 'company', id: task.company_id },
            project: { type: 'project', id: projectId },
            task: { type: 'task', id: task.id },
            agent: { type: 'agent', id: pair.agent.id },
            policyAllowsCoding: true,
          }),
        },
      },
    };
  }

  /**
   * ADR-0152: "Find runnable work" on the project Tasks tab, whatever the first deliverable's
   * progress. The same bounded pair scan and authoritative run preview as the first-run checklist
   * (`findPair`), limited to the project's ready coding tasks: state ready, naming one of the
   * repositories of the applications the project owns, and without an active run authorization
   * (that starts the task itself when its dependencies clear, ADR-0056). Employees per task as
   * the checklist orders them. A cursor of its own scope (tenant and project) continues the scan;
   * a changed candidate sequence restarts it. Reading starts, authorizes and reserves nothing.
   */
  async runnable(
    scope: TenantScope,
    role: Role,
    projectId: string,
    cursor?: string,
  ): Promise<z.infer<typeof RunnableWork>> {
    const r = await withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw new DomainError('not_found', 'The requested resource was not found.');
      const repos = await trx
        .selectFrom('repositories as r')
        .innerJoin('applications as a', 'a.id', 'r.application_id')
        .leftJoin('connections as c', 'c.id', 'r.connection_id')
        .select([
          'r.id',
          'r.owner_name',
          'r.repo_name',
          'r.provider',
          'r.verification_status',
          'c.provider as conn_provider',
          'c.status as conn_status',
        ])
        .where('a.owning_project_id', '=', projectId)
        .orderBy('r.created_at')
        .orderBy('r.id')
        .execute();
      const agents = await trx
        .selectFrom('agents')
        .select(['id', 'name', 'allowed_tools', 'model_routes'])
        .where('company_id', '=', project.company_id)
        .where('status', '=', 'active')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const tasks = repos.length
        ? await trx
            .selectFrom('tasks')
            .select(['id', 'title', 'version', 'repository_id', 'assignee_agent_id'])
            .where('project_id', '=', projectId)
            .where('state', '=', 'ready')
            .where(
              'repository_id',
              'in',
              repos.map((x) => x.id),
            )
            .orderBy('created_at')
            .orderBy('id')
            .execute()
        : [];
      const authorized = tasks.length
        ? await trx
            .selectFrom('task_run_intents')
            .select('task_id')
            .where(
              'task_id',
              'in',
              tasks.map((t) => t.id),
            )
            .where('state', '=', 'active')
            .where('run_id', 'is', null)
            .where('expires_at', '>', sql<Date>`now()`)
            .execute()
        : [];
      return {
        project,
        repos,
        agents,
        tasks,
        authorized: new Set(authorized.map((x) => x.task_id)),
      };
    });
    const { project, repos, agents, tasks, authorized } = r;
    const resume = cursor
      ? scanPosition(this.cursors.open(runnableScope(scope, projectId), cursor))
      : null;
    const policy = await this.runtime.getPolicy(scope, project.company_id);
    const coders = agents.filter(
      (a) => a.allowed_tools.includes(CODING_TOOL) && a.model_routes.length > 0,
    );
    const policyAllows = (a: (typeof agents)[number]) =>
      policy.allowedTools.includes(CODING_TOOL) &&
      (policy.routing === 'ordered'
        ? policy.allowedModelRoutes.includes(a.model_routes[0] ?? '')
        : a.model_routes.some((m) => policy.allowedModelRoutes.includes(m)));
    // ADR-0165: what a coding run can prepare a working copy from (verified GitHub, active).
    const usable = (x: (typeof repos)[number]) =>
      x.verification_status === 'verified' &&
      x.provider === 'github' &&
      x.conn_provider === 'github' &&
      x.conn_status === 'active';
    const goodRepo = new Set(repos.filter(usable).map((x) => x.id));
    const open = tasks.filter((t) => !authorized.has(t.id));
    const ordered = [
      ...open.filter((t) => goodRepo.has(t.repository_id ?? '')),
      ...open.filter((t) => !goodRepo.has(t.repository_id ?? '')),
    ];
    const emptyReason = !repos.length
      ? ('no_repository' as const)
      : !open.length
        ? ('no_ready_task' as const)
        : !coders.length
          ? ('no_coding_employee' as const)
          : null;
    const search = emptyReason
      ? null
      : await this.findPair(
          scope,
          ordered,
          (t) => [
            ...coders.filter((a) => a.id === t.assignee_agent_id),
            ...coders.filter((a) => a.id !== t.assignee_agent_id && policyAllows(a)),
            ...coders.filter((a) => a.id !== t.assignee_agent_id && !policyAllows(a)),
          ],
          resume,
          false,
          `policy v${policy.version}`,
        );
    const repoName = (id: string | null) => {
      const x = repos.find((y) => y.id === id);
      return x ? `${x.owner_name}/${x.repo_name}` : '';
    };
    const pairOf = (p: NonNullable<NonNullable<typeof search>['pair']>) => ({
      task: { id: p.task.id, title: p.task.title, version: p.task.version },
      agent: { id: p.agent.id, name: p.agent.name },
      repository: { id: p.task.repository_id ?? '', name: repoName(p.task.repository_id) },
      workerPool: p.preview.workerPool
        ? { id: p.preview.workerPool.id, name: p.preview.workerPool.name }
        : null,
      modelRoutes: p.preview.modelRoutes,
      effectiveTools: p.preview.effectiveTools,
    });
    const action = (kind: Kind, label: string, target: Subject): Step['nextAction'] => {
      const permitted = can(role, NEEDS[kind]);
      return {
        kind,
        label: permitted ? label : `${who(NEEDS[kind])} can: ${label.toLowerCase()}`,
        permitted,
        target,
      };
    };
    const pair = search?.pair ?? null;
    let match: z.infer<typeof RunnableWork>['match'] = null;
    let best: z.infer<typeof RunnableWork>['best'] = null;
    if (pair && search?.runnable) {
      const permitted = can(role, 'run.start');
      const label = `Open ${pair.agent.name}'s run preview`;
      match = {
        ...pairOf(pair),
        startPermitted: permitted,
        startLabel: permitted ? label : `${who('run.start')} can start a run`,
      };
    } else if (pair) {
      const blockers = pair.preview.reasons.filter((x) => x.blocking);
      best = {
        ...pairOf(pair),
        blockers,
        remedy: await this.remedy(scope, blockers[0], {
          action,
          company: { type: 'company', id: project.company_id },
          project: { type: 'project', id: projectId },
          task: { type: 'task', id: pair.task.id },
          agent: { type: 'agent', id: pair.agent.id },
          policyAllowsCoding: policy.allowedTools.includes(CODING_TOOL),
        }),
      };
    }
    return {
      projectId,
      companyId: project.company_id,
      outcome: match ? 'runnable' : best ? 'blocked' : 'none',
      match,
      best,
      emptyReason: search ? null : emptyReason,
      readyCodingTasks: tasks.length,
      authorized: tasks
        .filter((t) => authorized.has(t.id))
        .slice(0, MAX_ALTERNATIVES)
        .map((t) => ({ id: t.id, title: t.title })),
      scan: {
        candidates: search?.candidates ?? 0,
        judged: search?.judged ?? 0,
        checked: search?.checked ?? 0,
        evaluated: search?.evaluated ?? 0,
        complete: search?.complete ?? true,
        continued: search?.continued ?? false,
        restarted: search?.restarted ?? false,
        rechecked: search?.rechecked ?? 0,
        recovered: (search?.recovered ?? []).map((a) => ({ id: a.id, name: a.name })),
        cursor: search?.next
          ? this.cursors.seal(runnableScope(scope, projectId), search.next)
          : null,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * ADR-0182: what a project's Next task needs now. The runnable-work judgement (ADR-0152) for one
   * task: an active unexpired run authorization starts it itself (`authorized`, its own rules);
   * a task naming no repository of an application the project owns is `not_coding`; otherwise
   * the bounded pair scan (`findPair`) over the company's active coding employees in the
   * runnable-work order (assignee, then those the policy allows, then the rest). Any task state:
   * a task that is not ready shows that blocker. Reading starts, authorizes and reserves nothing.
   *
   * ADR-0191: a task naming no repository at all is `not_coding` with the repository-free
   * employee check offered (`employee.searched` false) or, when asked (`find`) or continued, run:
   * the same scan over the company's active employees with a model route, whatever their tools,
   * judged by the ordinary run preview. A task naming another project's repository is
   * `repository_outside_project` and never takes that path (`find` on it is 409).
   */
  async nextTaskReadiness(
    scope: TenantScope,
    role: Role,
    projectId: string,
    taskId: string,
    /**
     * ADR-0187: the choice's version, and where an earlier page's employee check stopped
     * ("Check more employees"). A cursor for another chosen task or version restarts the check.
     */
    choice: { version: number; cursor?: string; find?: boolean } = { version: 0 },
  ): Promise<z.infer<typeof ProjectNextTaskReadiness>> {
    const resume = choice.cursor
      ? this.openScan(choice.cursor, nextTaskScope(scope, projectId), null, {
          t: taskId,
          v: choice.version,
        })
      : null;
    const r = await withTenantTx(this.db, scope, async (trx) => {
      const task = await trx
        .selectFrom('tasks as t')
        .leftJoin('repositories as r', 'r.id', 't.repository_id')
        .leftJoin('applications as a', 'a.id', 'r.application_id')
        .select([
          't.id',
          't.title',
          't.version',
          't.company_id',
          't.repository_id',
          't.assignee_agent_id',
          'a.owning_project_id',
          'r.owner_name',
          'r.repo_name',
        ])
        .where('t.id', '=', taskId)
        .where('t.project_id', '=', projectId)
        .executeTakeFirst();
      if (!task) throw new DomainError('not_found', 'The requested resource was not found.');
      const authorized = await trx
        .selectFrom('task_run_intents')
        .select('task_id')
        .where('task_id', '=', taskId)
        .where('state', '=', 'active')
        .where('run_id', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .executeTakeFirst();
      const agents = await trx
        .selectFrom('agents')
        .select(['id', 'name', 'allowed_tools', 'model_routes'])
        .where('company_id', '=', task.company_id)
        .where('status', '=', 'active')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return { task, authorized: authorized !== undefined, agents };
    });
    const { task, agents } = r;
    const none = {
      match: null,
      best: null,
      judged: 0,
      candidates: 0,
      complete: true,
      cursor: null,
      continued: false,
      restarted: false,
      recovered: [],
    };
    if (r.authorized) return { kind: 'authorized', ...none };
    if (task.repository_id && task.owning_project_id !== projectId) {
      if (choice.find)
        throw new DomainError(
          'next_task_repository_outside_project',
          'The Next task names a repository of another project, so it is not a repository-free task; choose one of this project’s repositories for it.',
          { taskId: task.id, repositoryId: task.repository_id },
        );
      return { kind: 'repository_outside_project', ...none };
    }
    if (!task.repository_id)
      return this.repositoryFreeReadiness(scope, role, projectId, task, agents, choice, resume);
    const policy = await this.runtime.getPolicy(scope, task.company_id);
    const coders = agents.filter(
      (a) => a.allowed_tools.includes(CODING_TOOL) && a.model_routes.length > 0,
    );
    if (!coders.length) return { kind: 'no_coding_employee', ...none };
    const policyAllows = (a: (typeof agents)[number]) =>
      policy.allowedTools.includes(CODING_TOOL) &&
      (policy.routing === 'ordered'
        ? policy.allowedModelRoutes.includes(a.model_routes[0] ?? '')
        : a.model_routes.some((m) => policy.allowedModelRoutes.includes(m)));
    // ADR-0187: the round-28 scan with its skip revalidation and preview bound, continued from
    // a signed position bound to the reader, project, chosen task and choice version.
    const search = await this.findPair(
      scope,
      [task],
      (t) => [
        ...coders.filter((a) => a.id === t.assignee_agent_id),
        ...coders.filter((a) => a.id !== t.assignee_agent_id && policyAllows(a)),
        ...coders.filter((a) => a.id !== t.assignee_agent_id && !policyAllows(a)),
      ],
      resume,
      false,
      `policy v${policy.version}`,
    );
    const pairOf = (p: NonNullable<typeof search.pair>) => ({
      task: { id: task.id, title: task.title, version: task.version },
      agent: { id: p.agent.id, name: p.agent.name },
      repository: { id: task.repository_id ?? '', name: `${task.owner_name}/${task.repo_name}` },
      workerPool: p.preview.workerPool
        ? { id: p.preview.workerPool.id, name: p.preview.workerPool.name }
        : null,
      modelRoutes: p.preview.modelRoutes,
      effectiveTools: p.preview.effectiveTools,
    });
    const scan = {
      judged: search.judged,
      candidates: search.candidates,
      complete: search.complete,
      cursor: search.next
        ? this.cursors.seal(nextTaskScope(scope, projectId), {
            ...search.next,
            nt: task.id,
            nv: choice.version,
          })
        : null,
      continued: search.continued,
      restarted: search.restarted,
      recovered: search.recovered.map((a) => ({ id: a.id, name: a.name })),
    };
    const pair = search.pair;
    if (pair && search.runnable) {
      const permitted = can(role, 'run.start');
      const label = `Open ${pair.agent.name}'s run preview`;
      return {
        kind: 'runnable',
        match: {
          ...pairOf(pair),
          startPermitted: permitted,
          startLabel: permitted ? label : `${who('run.start')} can start a run`,
        },
        best: null,
        ...scan,
      };
    }
    if (!pair) return { kind: 'blocked', match: null, best: null, ...scan };
    const action = (kind: Kind, label: string, target: Subject): Step['nextAction'] => {
      const permitted = can(role, NEEDS[kind]);
      return {
        kind,
        label: permitted ? label : `${who(NEEDS[kind])} can: ${label.toLowerCase()}`,
        permitted,
        target,
      };
    };
    const blockers = pair.preview.reasons.filter((x) => x.blocking);
    return {
      kind: 'blocked',
      match: null,
      best: {
        ...pairOf(pair),
        blockers,
        remedy: await this.remedy(scope, blockers[0], {
          action,
          company: { type: 'company', id: task.company_id },
          project: { type: 'project', id: projectId },
          task: { type: 'task', id: task.id },
          agent: { type: 'agent', id: pair.agent.id },
          policyAllowsCoding: policy.allowedTools.includes(CODING_TOOL),
        }),
      },
      ...scan,
    };
  }

  /**
   * ADR-0165: "Find runnable blockers" on the company blocker view. The task blockers of the
   * blocker view (`BlockerImpactService.company`: open tasks other open tasks wait on, with a
   * dependency edge an open capability request owns left to that request) intersected with the
   * runnable-work rules (ADR-0152): state ready, naming a repository of an application its own
   * project owns, no active unexpired run authorization. Ranked by sole-blocker count, then
   * distinct downstream tasks, then direct tasks and title; the same bounded pair scan as the
   * runnable-work finder (`findPair`, collecting one runnable employee per task in rank order)
   * and its signed continuation in a scope of its own. `partial` when the graph read or the scan
   * hit a bound. Reading starts, authorizes and reserves nothing; a start re-checks everything.
   */
  async runnableBlockers(
    scope: TenantScope,
    role: Role,
    companyId: string,
    cursor?: string,
  ): Promise<z.infer<typeof RunnableBlockers>> {
    // 404 for a company that is not visible here, before any cursor or preview.
    const impact = await this.impact.company(scope, companyId);
    const blockers = impact.items.flatMap((i) =>
      i.blocker.kind === 'task' ? [{ ...i, task: i.blocker.task }] : [],
    );
    const ids = blockers.map((b) => b.task.id);
    const r = await withTenantTx(this.db, scope, async (trx) => {
      const tasks = ids.length
        ? await trx
            .selectFrom('tasks as t')
            .innerJoin('repositories as r', 'r.id', 't.repository_id')
            .innerJoin('applications as a', 'a.id', 'r.application_id')
            .select([
              't.id',
              't.title',
              't.version',
              't.repository_id',
              't.assignee_agent_id',
              'r.owner_name',
              'r.repo_name',
            ])
            .where('t.id', 'in', ids)
            .where('t.company_id', '=', companyId)
            .where('t.state', '=', 'ready')
            // The runnable-work rule: a repository of an application the task's project owns.
            .whereRef('a.owning_project_id', '=', 't.project_id')
            .execute()
        : [];
      const authorized = tasks.length
        ? await trx
            .selectFrom('task_run_intents')
            .select('task_id')
            .where(
              'task_id',
              'in',
              tasks.map((t) => t.id),
            )
            .where('state', '=', 'active')
            .where('run_id', 'is', null)
            .where('expires_at', '>', sql<Date>`now()`)
            .execute()
        : [];
      const agents = await trx
        .selectFrom('agents')
        .select(['id', 'name', 'allowed_tools', 'model_routes'])
        .where('company_id', '=', companyId)
        .where('status', '=', 'active')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      return { tasks, authorized: new Set(authorized.map((x) => x.task_id)), agents };
    });
    const resume = cursor
      ? scanPosition(this.cursors.open(blockersScope(scope, companyId), cursor))
      : null;
    const policy = await this.runtime.getPolicy(scope, companyId);
    const coders = r.agents.filter(
      (a) => a.allowed_tools.includes(CODING_TOOL) && a.model_routes.length > 0,
    );
    const policyAllows = (a: (typeof coders)[number]) =>
      policy.allowedTools.includes(CODING_TOOL) &&
      (policy.routing === 'ordered'
        ? policy.allowedModelRoutes.includes(a.model_routes[0] ?? '')
        : a.model_routes.some((m) => policy.allowedModelRoutes.includes(m)));
    const byId = new Map(r.tasks.map((t) => [t.id, t]));
    const impactOf = new Map(blockers.map((b) => [b.task.id, b]));
    // Rank: sole-blocker count, then distinct downstream work, then direct dependents, title.
    const ranked = blockers
      .filter((b) => byId.has(b.task.id))
      .sort(
        (a, b) =>
          b.soleBlockerTasks - a.soleBlockerTasks ||
          b.downstreamTasks - a.downstreamTasks ||
          b.directTasks - a.directTasks ||
          a.task.title.localeCompare(b.task.title) ||
          a.task.id.localeCompare(b.task.id),
      );
    const candidates = ranked
      .filter((b) => !r.authorized.has(b.task.id))
      .flatMap((b) => {
        const t = byId.get(b.task.id);
        return t ? [t] : [];
      });
    const emptyReason = !blockers.length
      ? ('no_blocking_task' as const)
      : !candidates.length
        ? ('no_ready_coding_blocker' as const)
        : !coders.length
          ? ('no_coding_employee' as const)
          : null;
    const search = emptyReason
      ? null
      : await this.findPair(
          scope,
          candidates,
          (t) => [
            ...coders.filter((a) => a.id === t.assignee_agent_id),
            ...coders.filter((a) => a.id !== t.assignee_agent_id && policyAllows(a)),
            ...coders.filter((a) => a.id !== t.assignee_agent_id && !policyAllows(a)),
          ],
          resume,
          true,
          `policy v${policy.version}`,
        );
    type Found = NonNullable<typeof search>['found'][number];
    const view = (p: Found) => {
      const b = impactOf.get(p.task.id);
      if (!b) throw new Error(`blocker ${p.task.id} was not ranked`);
      return {
        task: { id: p.task.id, title: p.task.title, version: p.task.version },
        agent: { id: p.agent.id, name: p.agent.name },
        repository: {
          id: p.task.repository_id ?? '',
          name: `${p.task.owner_name}/${p.task.repo_name}`,
        },
        workerPool: p.preview.workerPool
          ? { id: p.preview.workerPool.id, name: p.preview.workerPool.name }
          : null,
        modelRoutes: p.preview.modelRoutes,
        effectiveTools: p.preview.effectiveTools,
        projectId: b.task.projectId,
        projectName: b.task.projectName,
        soleBlockerTasks: b.soleBlockerTasks,
        soleBlocker: b.soleBlocker,
        directTasks: b.directTasks,
        downstreamTasks: b.downstreamTasks,
        partial: b.partial,
      };
    };
    const permitted = can(role, 'run.start');
    const items = (search?.found ?? []).map((p) => ({
      ...view(p),
      startPermitted: permitted,
      startLabel: permitted
        ? `Open ${p.agent.name}'s run preview`
        : `${who('run.start')} can start a run`,
    }));
    const action = (kind: Kind, label: string, target: Subject): Step['nextAction'] => {
      const ok = can(role, NEEDS[kind]);
      return {
        kind,
        label: ok ? label : `${who(NEEDS[kind])} can: ${label.toLowerCase()}`,
        permitted: ok,
        target,
      };
    };
    const pair = search?.pair ?? null;
    let closest: z.infer<typeof RunnableBlockers>['closest'] = null;
    if (pair && !items.length) {
      const blocking = pair.preview.reasons.filter((x) => x.blocking);
      closest = {
        ...view(pair),
        blockers: blocking,
        remedy: await this.remedy(scope, blocking[0], {
          action,
          company: { type: 'company', id: companyId },
          project: { type: 'project', id: impactOf.get(pair.task.id)?.task.projectId ?? '' },
          task: { type: 'task', id: pair.task.id },
          agent: { type: 'agent', id: pair.agent.id },
          policyAllowsCoding: policy.allowedTools.includes(CODING_TOOL),
        }),
      };
    }
    const complete = search?.complete ?? true;
    return {
      companyId,
      items,
      closest,
      emptyReason: search ? null : emptyReason,
      blockingTasks: blockers.length,
      readyCodingBlockers: ranked.length,
      authorized: ranked
        .filter((b) => r.authorized.has(b.task.id))
        .slice(0, MAX_ALTERNATIVES)
        .map((b) => ({ id: b.task.id, title: b.task.title })),
      scan: {
        candidates: search?.candidates ?? 0,
        judged: search?.judged ?? 0,
        checked: search?.checked ?? 0,
        evaluated: search?.evaluated ?? 0,
        complete,
        continued: search?.continued ?? false,
        restarted: search?.restarted ?? false,
        cursor: search?.next
          ? this.cursors.seal(blockersScope(scope, companyId), search.next)
          : null,
      },
      graphPartial: impact.partial,
      partial: impact.partial || !complete,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * ADR-0098: the first task-employee pair the authoritative run preview passes for, in the
   * order given (tasks in order, each with its employees in order), or else the evaluated pair
   * with the fewest blocking reasons. Bounded: at most MAX_PREVIEWS previews over at most
   * MAX_TASKS tasks per call. A blocker that belongs to the task (not ready, a dependency) skips
   * that task for every other employee, and one that belongs to the employee (paused, its pool,
   * its routes, its paid routes under the project's spend limit) skips that employee for every
   * other task; both are counted as judged. Read-only: the preview starts, reserves and records
   * nothing.
   *
   * ADR-0106: the candidates are one deterministic sequence of pairs, and a stopped scan returns
   * `next`, the position to continue from: the first pair not yet judged, the employees already
   * ruled out, the best blocked pair and a fingerprint of the sequence and of `basis` (the facts
   * the order rests on, such as the policy version). A continuation whose fingerprint no longer
   * matches (a task, an assignment, an employee or the policy changed) starts a fresh scan from
   * the first pair instead (`restarted`). The scan is exhausted only when every pair of the
   * sequence has been judged.
   *
   * ADR-0182: an employee skip is carried only once revalidated. A continuation first re-previews
   * the pair that ruled each carried employee out (`rechecked`, charged to MAX_PREVIEWS but not
   * to `checked`, at most MAX_PREVIEWS - 1 of them so the page still advances); one whose
   * employee blocker is gone (`recovered`) is no longer skipped and its pairs from that pair on
   * are judged again before the scan moves past the earlier `next`. Skips beyond the recheck
   * budget are rechecked first on the next page, and the scan is not complete until they are.
   */
  private async findPair<T extends { id: string }, A extends { id: string }>(
    scope: TenantScope,
    taskList: T[],
    agentsFor: (t: T) => A[],
    resume: ScanPosition | null = null,
    /**
     * ADR-0165: keep scanning after a runnable pair, one pair per task (`found`, in order),
     * within the same bounds; the scan is then complete only when every pair was judged.
     */
    collect = false,
    /** ADR-0182: what else the sequence rests on (the execution policy version). */
    basis = '',
    /**
     * ADR-0191: a pair must get the coding tool to count (every caller but the repository-free
     * Next task check, which judges a run with whatever tools the preview grants).
     */
    coding = true,
  ) {
    const flat = taskList.flatMap((task) => agentsFor(task).map((agent) => ({ task, agent })));
    const candidates = flat.length;
    const fp = createHash('sha256')
      .update(JSON.stringify([basis, flat.map((c) => [c.task.id, c.agent.id])]))
      .digest('base64url')
      .slice(0, 22);
    const from = resume && resume.fp === fp && resume.next <= candidates ? resume : null;
    const restarted = resume !== null && from === null;
    // A signed position names pairs of this very sequence; anything else is not ours.
    const names = (x: ScanSkip) => x.i < candidates && flat[x.i]?.agent.id === x.a;
    if (
      from &&
      (!from.skip.every((x) => names(x) && x.i < from.next) ||
        !from.redo.every((x) => x.i < candidates) ||
        from.upto > candidates)
    )
      throw invalidScan();
    type Pair = { task: T; agent: A; preview: Preview; blockers: number };
    let best: Pair | null = null;
    const found: Pair[] = [];
    let evaluated = 0;
    let checked = from?.checked ?? 0;
    const skipTask = new Set<string>();
    const skipAgent = new Map<string, number>();
    const previewedTasks = new Set<string>();
    const isCoding = (p: Preview) => !coding || p.effectiveTools.includes(CODING_TOOL);
    const agentBlocked = (p: Preview) =>
      !isCoding(p) || p.reasons.some((x) => x.blocking && AGENT_BLOCKERS.has(x.code));
    // ADR-0182: revalidate each carried employee skip on the pair that ruled it out.
    // An employee already being reconsidered continues where the earlier page stopped.
    const redoFrom = new Map<string, number>(
      (from?.redo ?? []).map((x) => [x.a, Math.max(x.i, from?.next ?? 0)]),
    );
    const cached = new Map<number, Preview>();
    const recovered: A[] = [];
    // Carried skips past the recheck budget stay skipped, unverified, and are rechecked first
    // on the next page; the scan is not complete while any remain.
    const unverified: ScanSkip[] = [];
    let rechecked = 0;
    for (const x of from?.skip ?? []) {
      const c = flat[x.i];
      if (!c) continue;
      if (rechecked >= MAX_PREVIEWS - 1) {
        unverified.push(x);
        skipAgent.set(x.a, x.i);
        continue;
      }
      // Charged to the preview bound, not counted as a pair checked: the pair was judged.
      const preview = await this.runtime.previewRun(scope, c.task.id, c.agent.id);
      rechecked += 1;
      evaluated += 1;
      if (agentBlocked(preview)) {
        skipAgent.set(x.a, x.i);
        continue;
      }
      // Its blocker cleared: its pairs from the one that ruled it out on are judged again.
      cached.set(x.i, preview);
      recovered.push(c.agent);
      redoFrom.set(x.a, Math.min(redoFrom.get(x.a) ?? x.i, x.i));
    }
    const upto = Math.max(from?.upto ?? 0, from?.next ?? 0);
    const redoStart = Math.min(...[...redoFrom.values()].filter((n) => n < upto));
    const done = (i: number, pair: Pair | null, runnable: boolean) => ({
      pair,
      runnable,
      evaluated,
      candidates,
      checked,
      judged: Math.max(i, upto),
      complete: (runnable && !collect) || (i >= candidates && unverified.length === 0),
      continued: from !== null,
      restarted,
      rechecked,
      recovered,
    });
    let i = Math.min(from?.next ?? 0, Number.isFinite(redoStart) ? redoStart : candidates);
    for (; i < candidates; i += 1) {
      const c = flat[i];
      if (!c) break;
      const { task: t, agent: a } = c;
      // Below `upto` only an employee being reconsidered has pairs left to judge.
      if (i < upto && !(i >= (redoFrom.get(a.id) ?? Infinity))) continue;
      if (skipTask.has(t.id) || skipAgent.has(a.id)) continue;
      let preview = cached.get(i);
      if (!preview) {
        if (
          evaluated >= MAX_PREVIEWS ||
          (!previewedTasks.has(t.id) && previewedTasks.size >= MAX_TASKS)
        )
          break;
        preview = await this.runtime.previewRun(scope, t.id, a.id);
        evaluated += 1;
        checked += 1;
      }
      previewedTasks.add(t.id);
      const blocking = preview.reasons.filter((x) => x.blocking);
      const coding = isCoding(preview);
      if (preview.ready && coding && !collect)
        return {
          ...done(i + 1, { task: t, agent: a, preview, blockers: 0 }, true),
          next: null,
          found,
        };
      if (preview.ready && coding) {
        // The task's remaining employees are not judged: it has one that can start.
        found.push({ task: t, agent: a, preview, blockers: 0 });
        skipTask.add(t.id);
        continue;
      }
      const blockers = blocking.length + (coding ? 0 : 1);
      if (!best || blockers < best.blockers) best = { task: t, agent: a, preview, blockers };
      if (blocking.some((x) => TASK_BLOCKERS.has(x.code))) skipTask.add(t.id);
      // Every candidate task names a repository, so a run without the coding tool is the
      // employee's grants or the policy, never the task.
      if (agentBlocked(preview)) skipAgent.set(a.id, i);
    }
    // An earlier page's best pair has fewer blockers (or this page ran no preview): show it,
    // re-previewed so its reasons are current. Not counted as a pair checked: it was judged.
    const prior = from?.best ?? null;
    const carried = prior
      ? flat.find((c) => c.task.id === prior.t && c.agent.id === prior.a)
      : undefined;
    if (carried && prior && found.length === 0 && (!best || prior.b < best.blockers)) {
      const preview = await this.runtime.previewRun(scope, carried.task.id, carried.agent.id);
      const coding = isCoding(preview);
      const blockers = preview.reasons.filter((x) => x.blocking).length + (coding ? 0 : 1);
      if (preview.ready && coding) {
        const pair = { ...carried, preview, blockers: 0 };
        if (!collect) return { ...done(i, pair, true), next: null, found };
        found.push(pair);
      } else best = { ...carried, preview, blockers };
    }
    const result = found[0] ? done(i, found[0], true) : done(i, best, false);
    const next: ScanPosition | null = result.complete
      ? null
      : {
          v: 2,
          fp,
          next: i,
          checked,
          skip: [
            ...unverified,
            ...[...skipAgent]
              .filter(([a]) => !unverified.some((x) => x.a === a))
              .map(([a, at]) => ({ a, i: at })),
          ],
          // Still to judge again below `upto`: reconsidered employees not ruled out again.
          redo:
            i < upto
              ? [...redoFrom].flatMap(([a, at]) => (skipAgent.has(a) ? [] : [{ a, i: at }]))
              : [],
          upto: i < upto ? upto : 0,
          best: best ? { t: best.task.id, a: best.agent.id, b: best.blockers } : null,
        };
    return { ...result, next, found };
  }

  /** The control that resolves `code`, the first blocking reason of the pair shown (ADR-0098). */
  private async remedy(
    scope: TenantScope,
    reason: Preview['reasons'][number] | undefined,
    c: {
      action: (kind: Kind, label: string, target: Subject) => Step['nextAction'];
      company: Subject;
      project: Subject;
      task: Subject;
      agent: Subject;
      policyAllowsCoding: boolean;
    },
  ): Promise<Step['nextAction']> {
    const code: ReadinessCode | undefined = reason?.code;
    const repo = reason?.repository;
    switch (code) {
      // ADR-0165: the repository's coding blocker, fixed where the repository is chosen or read.
      case 'repository_local_only': {
        if (!repo) return c.action('prepare_task', 'Open the task', c.task);
        const github = await withTenantTx(this.db, scope, (trx) =>
          trx
            .selectFrom('repositories as r')
            .innerJoin('applications as a', 'a.id', 'r.application_id')
            .select('r.id')
            .where('a.owning_project_id', '=', repo.projectId)
            .where('r.provider', '=', 'github')
            .limit(1)
            .executeTakeFirst(),
        );
        // The task page keeps the task and the employee (its run preview opens on them).
        return github
          ? c.action('prepare_task', 'Choose a GitHub repository for the task', {
              ...c.task,
              ...(c.agent.type === 'agent' ? { agentId: c.agent.id } : {}),
            })
          : c.action('register_repository', 'Register a GitHub repository', {
              type: 'application',
              id: repo.applicationId,
            });
      }
      case 'repository_unverified':
      case 'repository_connection_inactive':
        return repo
          ? c.action(
              'verify_repository',
              code === 'repository_unverified'
                ? 'Verify the repository'
                : 'Verify through an active GitHub connection',
              { type: 'repository', id: repo.id, applicationId: repo.applicationId },
            )
          : c.action('connect_github', 'Connect GitHub', c.company);
      case 'repository_credential_missing':
        return c.action('connect_github', 'Reconnect GitHub', c.company);
      case 'no_model_route':
        return c.action('edit_policy', 'Edit the execution policy', c.company);
      case 'task_not_ready':
        return c.action('prepare_task', 'Move the task to ready', c.task);
      case 'dependency_open': {
        const open = await withTenantTx(this.db, scope, (trx) =>
          firstOpenDependency(trx, c.task.id),
        );
        return open
          ? c.action('prepare_task', `Open "${open.title}", which it waits for`, {
              type: 'task',
              id: open.id,
            })
          : c.action('prepare_task', 'Open the task', c.task);
      }
      case 'spend_limit_exhausted':
        return c.action('raise_spend_limit', 'Raise the project spend limit', c.project);
      case 'agent_paused':
        return c.action('configure_employee', 'Resume the AI employee', c.agent);
      case 'agent_retired':
      case 'pools_disabled':
      case 'pool_revoked':
      case 'pool_offline':
      case 'pool_worker_outdated':
      case 'pool_paid_route_capped':
      case 'pool_paid_route_unbounded':
        return c.action('configure_employee', 'Open the AI employee', c.agent);
      case undefined:
        return c.policyAllowsCoding
          ? c.action('configure_employee', 'Open the AI employee', c.agent)
          : c.action('edit_policy', 'Edit the execution policy', c.company);
      default:
        return c.action('prepare_task', 'Open the task', c.task);
    }
  }

  /**
   * What the first-deliverable steps are judged on (ADR-0094), read in the checklist's
   * transaction: project activation (the first human acceptance of one of the project's tasks and
   * its receipt), the first coding run, and the task the founder is working through now (the
   * latest coding run's task, unless cancelled) with its latest coding run, that run's pull
   * requests and evidence, the latest rework and who may review it.
   */
  private async delivery(trx: Transaction<Schema>, scope: TenantScope, projectId: string) {
    const members = new Map(
      (
        await sql<{ user_id: string; display_name: string }>`
          SELECT user_id, display_name FROM auth.tenant_members()`.execute(trx)
      ).rows.map((m) => [m.user_id, m.display_name]),
    );
    const name = (id: string) =>
      id === scope.userId ? 'you' : (members.get(id) ?? `a former member (${id.slice(0, 8)})`);
    const accepted = await trx
      .selectFrom('task_transitions as x')
      .innerJoin('tasks as t', 't.id', 'x.task_id')
      .leftJoin('task_acceptance_receipts as rc', 'rc.transition_id', 'x.id')
      .select([
        'x.id',
        'x.task_id',
        'x.actor_id',
        'x.created_at',
        't.title',
        'rc.transition_id as receipt',
        'rc.reviewed_run_id',
        'rc.pull_request_id',
        'rc.pr_number',
        'rc.pr_head_sha',
        'rc.pr_selection',
      ])
      .where('t.project_id', '=', projectId)
      .where('x.to_state', '=', 'accepted')
      .where('x.actor_type', '=', 'human')
      .orderBy('x.created_at')
      .orderBy('x.id')
      .limit(1)
      .executeTakeFirst();
    const activation = accepted
      ? {
          taskId: accepted.task_id,
          taskTitle: accepted.title,
          transitionId: accepted.id,
          acceptedAt: accepted.created_at,
          acceptedBy: accepted.actor_id,
          acceptedByName: name(accepted.actor_id),
          hasReceipt: accepted.receipt !== null,
          // Attributed only to what the receipt records the reviewer reviewed.
          runId: accepted.reviewed_run_id,
          pullRequest:
            accepted.pr_selection === 'reviewed' &&
            accepted.pull_request_id &&
            accepted.pr_number !== null &&
            accepted.pr_head_sha
              ? {
                  id: accepted.pull_request_id,
                  number: accepted.pr_number,
                  headSha: accepted.pr_head_sha,
                }
              : null,
        }
      : null;
    const coding = () =>
      trx
        .selectFrom('agent_runs as r')
        .innerJoin('tasks as t', 't.id', 'r.task_id')
        .innerJoin('agents as a', 'a.id', 'r.agent_id')
        .select([
          'r.id',
          'r.task_id as taskId',
          't.title as taskTitle',
          't.state as taskState',
          't.repository_id as taskRepositoryId',
          'a.name as agentName',
          'r.agent_id as agentId',
          'r.state',
          'r.failure_reason',
          'r.created_at as createdAt',
          'r.ended_at as endedAt',
        ])
        .where('r.project_id', '=', projectId)
        .where((eb) => eb(eb.val(CODING_TOOL), '=', eb.fn.any('r.effective_tools')));
    const firstCodingRun = await coding()
      .orderBy('r.created_at')
      .orderBy('r.id')
      .limit(1)
      .executeTakeFirst();
    const focusTaskId =
      activation?.taskId ??
      (
        await coding()
          .where('t.state', '<>', 'cancelled')
          .orderBy('r.created_at', 'desc')
          .orderBy('r.id', 'desc')
          .limit(1)
          .executeTakeFirst()
      )?.taskId;
    if (!focusTaskId) return { activation, firstCodingRun, focus: null, name };
    const task = await trx
      .selectFrom('tasks')
      .select([
        'id',
        'title',
        'state',
        'reviewer_user_id',
        'created_by',
        'version',
        'repository_id',
      ])
      .where('id', '=', focusTaskId)
      .executeTakeFirstOrThrow();
    const latest = await coding()
      .where('r.task_id', '=', focusTaskId)
      .orderBy('r.created_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const rework = await trx
      .selectFrom('task_transitions')
      .select(['id', 'actor_id', 'reason', 'created_at'])
      .where('task_id', '=', focusTaskId)
      .where('from_state', '=', 'in_review')
      .where('to_state', '=', 'ready')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const prs = latest
      ? await trx
          .selectFrom('pull_requests')
          .select(['id', 'number', 'state', 'checks_status'])
          .where('run_id', '=', latest.id)
          .orderBy('created_at')
          .orderBy('id')
          .execute()
      : [];
    const evidence = latest
      ? Number(
          (
            await trx
              .selectFrom('evidence_records')
              .select((eb) => eb.fn.countAll<string>().as('n'))
              .where((eb) =>
                eb.or([
                  eb.and([eb('subject_type', '=', 'run'), eb('subject_id', '=', latest.id)]),
                  ...(prs.length
                    ? [
                        eb.and([
                          eb('subject_type', '=', 'pull_request'),
                          eb(
                            'subject_id',
                            'in',
                            prs.map((x) => x.id),
                          ),
                        ]),
                      ]
                    : []),
                ]),
              )
              .executeTakeFirstOrThrow()
          ).n,
        )
      : 0;
    // ADR-0133: what the next task action beside a failed run is derived from: the task's active
    // run authorization and the first open work it waits for, read in this transaction.
    const failedLatest =
      latest &&
      latest.state !== 'succeeded' &&
      latest.state !== 'queued' &&
      latest.state !== 'running';
    const [intent, waits] = failedLatest
      ? await Promise.all([
          trx
            .selectFrom('task_run_intents as i')
            .innerJoin('agents as a', 'a.id', 'i.agent_id')
            .select([
              'i.id',
              'i.task_version',
              'i.expires_at',
              'a.name as agent_name',
              'i.start_from_run_id',
              'i.start_from_terminal_seq',
              'i.start_from_manifest_digest',
            ])
            .where('i.task_id', '=', focusTaskId)
            .where('i.state', '=', 'active')
            .where('i.run_id', 'is', null)
            .where('i.expires_at', '>', sql<Date>`now()`)
            .executeTakeFirst(),
          firstOpenDependency(trx, focusTaskId),
        ])
      : [undefined, undefined];
    // ADR-0175: whether a fresh run can continue from the failed run's files, by the same
    // resolver the start uses (it re-checks at start), and whether its publication was withheld.
    const source =
      failedLatest && latest
        ? await resolveSource(trx, scope.tenantId, latest.id, task.repository_id)
        : null;
    const withheld =
      source !== null &&
      (await trx
        .selectFrom('run_events')
        .select('seq')
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', source.runId)
        .where('type', '=', 'PUBLICATION_WITHHELD')
        .limit(1)
        .executeTakeFirst()) !== undefined;
    const inReview = task.state === 'in_review';
    const [reviewers, myBasis, stranded] = inReview
      ? await Promise.all([
          eligibleReviewers(trx, task.id),
          taskReviewBasis(trx, task.id, scope.userId),
          task.reviewer_user_id ? unavailableReviewers(trx, { taskId: task.id }) : [],
        ])
      : [[], null, []];
    return {
      activation,
      firstCodingRun,
      name,
      focus: {
        task,
        latest,
        rework,
        prs,
        evidence,
        reviewers: reviewers.map((id) => ({ id, name: name(id) })),
        myBasis,
        stranded: stranded[0] ?? null,
        intent: intent ?? null,
        waits: waits ? { id: waits.id, title: waits.title } : null,
        source: source ? { resolved: source, withheld } : null,
      },
    };
  }

  /** Steps 9–11 (ADR-0094): inspect the result, review it, the first deliverable accepted. */
  private deliverySteps(
    role: Role,
    d: Awaited<ReturnType<CodingSetupService['delivery']>>,
    action: (kind: Kind, label: string, target: Subject) => Step['nextAction'],
    step: (
      key: Step['key'],
      title: string,
      s: Pick<Step, 'state' | 'evidence'> & Partial<Step>,
    ) => Step,
    /** ADR-0108: where "Choose the next task" leads after a cancelled attempt. */
    nextTask: Subject,
  ): Step[] {
    const INSPECT = 'Inspect the result';
    const REVIEW = 'Review or request changes';
    const ACCEPTED = 'First deliverable accepted';
    const a = d.activation;
    const f = d.focus;
    const taskOf = (id: string): Subject => ({ type: 'task', id });
    const runLink = (id: string, label: string) => ({
      label,
      subject: { type: 'run' as const, id },
    });

    // Activation: the first human acceptance, whatever else happened since.
    if (a) {
      const when = a.acceptedAt.toISOString();
      const links = [
        ...(a.runId ? [runLink(a.runId, 'Accepted run')] : []),
        ...(a.pullRequest
          ? [
              {
                label: `Pull request #${a.pullRequest.number}`,
                subject: { type: 'pull_request' as const, id: a.pullRequest.id, taskId: a.taskId },
              },
            ]
          : []),
        { label: 'Evidence', subject: { type: 'task_evidence' as const, id: a.taskId } },
      ];
      const what = !a.hasReceipt
        ? 'It was accepted before acceptance receipts were kept, so which run or pull request it accepted is not recorded.'
        : a.runId || a.pullRequest
          ? `The acceptance receipt names ${[
              a.runId ? 'the run reviewed' : null,
              a.pullRequest
                ? `pull request #${a.pullRequest.number} at ${a.pullRequest.headSha.slice(0, 12)}`
                : null,
            ]
              .filter(Boolean)
              .join(' and ')}.`
          : 'The acceptance receipt names no particular run or pull request.';
      return [
        step('inspect_result', INSPECT, {
          state: 'done',
          evidence: a.runId
            ? `The accepted run's result was inspected in review.`
            : `"${a.taskTitle}" was inspected in review.`,
          subject: a.runId ? { type: 'run', id: a.runId } : taskOf(a.taskId),
          links: a.runId ? [] : links.filter((l) => l.subject.type === 'task_evidence'),
        }),
        step('review_decision', REVIEW, {
          state: 'done',
          evidence: `${cap(d.name(a.acceptedBy))} accepted "${a.taskTitle}".`,
          observedAt: when,
          subject: taskOf(a.taskId),
        }),
        step('first_deliverable_accepted', ACCEPTED, {
          state: 'done',
          evidence: `"${a.taskTitle}" was accepted by ${d.name(a.acceptedBy)}. ${what}`,
          observedAt: when,
          subject: taskOf(a.taskId),
          links,
        }),
      ];
    }

    const notYet = step('first_deliverable_accepted', ACCEPTED, {
      state: 'waiting',
      evidence:
        'Completed when a person accepts a deliverable of this project. A succeeded run, passing checks or an opened pull request alone does not complete it.',
    });
    // ADR-0108: every attempt so far was cancelled before activation. The first run stays as
    // history; what is next is another task (steps 7–8 show the resumed pair scan).
    const cancelled = d.firstCodingRun;
    if (!f && cancelled)
      return [
        step('inspect_result', INSPECT, {
          state: 'todo',
          evidence: `${cancelled.agentName}'s first coding run on "${cancelled.taskTitle}" ${cancelled.state}${
            cancelled.failure_reason ? `: ${cancelled.failure_reason.replace(/\.$/, '')}` : ''
          }, and the task was cancelled, so it stays in the history. ${
            nextTask.type === 'task'
              ? 'The next task can start now.'
              : 'Another task needs to be ready to run next.'
          }`,
          observedAt: iso(cancelled.endedAt ?? cancelled.createdAt),
          subject: { type: 'run', id: cancelled.id },
          links: [
            runLink(cancelled.id, 'First attempt'),
            { label: 'Cancelled task', subject: taskOf(cancelled.taskId) },
          ],
          nextAction: action('choose_task', 'Choose the next task', nextTask),
        }),
        step('review_decision', REVIEW, {
          state: 'waiting',
          evidence: 'Needs a finished coding run on the next task to review.',
        }),
        notYet,
      ];
    if (!f || !f.latest)
      return [
        step('inspect_result', INSPECT, {
          state: 'waiting',
          evidence: 'Needs the first coding run.',
        }),
        step('review_decision', REVIEW, {
          state: 'waiting',
          evidence: 'Needs a finished coding run to review.',
        }),
        notYet,
      ];
    const { task, latest: run } = f;
    const t = taskOf(task.id);
    // Changes were requested after the latest run: the replacement run has not started yet.
    const awaitingReplacement = f.rework && f.rework.created_at > run.createdAt;
    const replacement =
      f.rework && f.rework.created_at < run.createdAt ? 'the replacement run after rework' : null;
    const prLinks = f.prs.map((p) => ({
      label: `Pull request #${p.number}`,
      subject: { type: 'pull_request' as const, id: p.id, taskId: task.id },
    }));
    const evidenceLink = {
      label: `Evidence (${f.evidence})`,
      subject: { type: 'task_evidence' as const, id: task.id },
    };
    // ADR-0133: an earlier attempt that did not succeed stays in the onboarding history.
    const first = d.firstCodingRun;
    const history =
      first && first.id !== run.id && first.state !== 'succeeded'
        ? [runLink(first.id, `First attempt (${first.state})`)]
        : [];

    let inspect: Step;
    if (awaitingReplacement && f.rework) {
      inspect = step('inspect_result', INSPECT, {
        state: 'todo',
        evidence: `${cap(d.name(f.rework.actor_id))} requested changes: "${f.rework.reason}". The replacement run has not started.`,
        observedAt: iso(f.rework.created_at),
        subject: t,
        links: [runLink(run.id, 'Run sent back')],
        nextAction:
          task.state === 'ready'
            ? action('start_run', 'Start the replacement run', t)
            : action('prepare_task', 'Open the task', t),
      });
    } else if (run.state === 'queued' || run.state === 'running') {
      inspect = step('inspect_result', INSPECT, {
        state: 'todo',
        evidence: `${run.agentName}'s ${replacement ?? 'coding run'} is ${run.state}; its result appears here when it finishes.`,
        observedAt: iso(run.createdAt),
        subject: { type: 'run', id: run.id },
        links: history,
        nextAction: action('inspect_run', 'Follow the run', { type: 'run', id: run.id }),
      });
    } else if (run.state !== 'succeeded') {
      const r = recoveryFor(role, task, run, f.intent, f.waits, continueFromOf(f.source));
      inspect = step('inspect_result', INSPECT, {
        state: 'todo',
        evidence: `${run.agentName}'s ${replacement ?? 'coding run'} ${run.state}${
          run.failure_reason ? `: ${run.failure_reason.replace(/\.$/, '')}` : ''
        }. "${task.title}" is ${words(task.state)}.${r.note ? ` ${r.note}` : ''}`,
        observedAt: iso(run.endedAt ?? run.createdAt),
        subject: { type: 'run', id: run.id },
        // ADR-0133: the failed run stays one click away whatever the next action is.
        links: [runLink(run.id, 'Inspect failed run'), ...history, evidenceLink],
        nextAction: r.next(action, taskOf),
        recovery: r.recovery,
      });
    } else {
      const outcome = f.prs.length
        ? `It opened ${f.prs.map((p) => `pull request #${p.number} (checks ${p.checks_status})`).join(', ')}.`
        : 'No files were changed, so no pull request was opened.';
      inspect = step('inspect_result', INSPECT, {
        state: 'done',
        evidence: `${run.agentName}'s ${replacement ?? 'coding run'} succeeded. ${outcome} ${
          f.evidence === 1 ? '1 evidence record.' : `${f.evidence} evidence records.`
        }`,
        observedAt: iso(run.endedAt ?? run.createdAt),
        subject: { type: 'run', id: run.id },
        links: [...prLinks, ...history, evidenceLink],
      });
    }

    let review: Step;
    if (task.state === 'in_review' && !awaitingReplacement) {
      const who = f.reviewers.map((x) => x.name);
      const names =
        who.length <= 3 ? list(who) : `${who.slice(0, 3).join(', ')} and ${who.length - 3} others`;
      const stranded = f.stranded;
      review = step('review_decision', REVIEW, {
        state: 'todo',
        evidence: stranded
          ? `"${task.title}" names ${d.name(task.reviewer_user_id ?? '')} as reviewer, who ${stranded.detail}. Nobody else may decide it until an owner or admin reassigns the review.`
          : task.reviewer_user_id
            ? `"${task.title}" waits for its named reviewer, ${d.name(task.reviewer_user_id)}, to accept it or request changes.`
            : `"${task.title}" waits for review. ${cap(names || 'nobody')} can accept it or request changes${
                f.myBasis === 'sole_reviewer'
                  ? '; nobody else here may review work, so you review your own task'
                  : ''
              }.`,
        subject: t,
        nextAction: stranded
          ? (() => {
              const mayReassign = role === 'owner' || role === 'admin';
              return {
                kind: 'reassign_reviewer' as const,
                label: mayReassign
                  ? 'Reassign the review'
                  : 'Owners and admins can: reassign the review',
                permitted: mayReassign,
                target: t,
              };
            })()
          : {
              kind: 'review_task' as const,
              label: f.myBasis
                ? 'Review the work'
                : `${cap(names || 'nobody')} can: review the work`,
              permitted: f.myBasis !== null,
              target: t,
            },
      });
    } else if (awaitingReplacement && f.rework) {
      review = step('review_decision', REVIEW, {
        state: 'waiting',
        evidence: 'Changes were requested; the replacement run comes back here for review.',
        observedAt: iso(f.rework.created_at),
        subject: t,
      });
    } else
      review = step('review_decision', REVIEW, {
        state: 'waiting',
        evidence: `Needs a finished run to review; "${task.title}" is ${words(task.state)}.`,
        subject: t,
      });
    return [inspect, review, task.state === 'in_review' ? { ...notYet, state: 'todo' } : notYet];
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** "a", "a and b", "a, b and c". */
const list = (xs: string[]) =>
  xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : (xs[0] ?? '');

type FocusTask = {
  id: string;
  title: string;
  state: string;
  version: number;
  repository_id: string | null;
};
type FailedRun = { id: string; agentId: string };
type ActiveIntent = {
  id: string;
  task_version: number;
  expires_at: Date;
  agent_name: string;
  start_from_run_id: string | null;
  start_from_terminal_seq: number | null;
  start_from_manifest_digest: string | null;
};
type ContinueFrom = NonNullable<Recovery['continueFrom']>;
/**
 * ADR-0175: refusals worth saying beside a failed run: its files exist but cannot be used. The
 * others (no file written, no working copy, a pull request, a continuation) leave nothing to
 * continue from, so the checklist says nothing about files.
 */
const SHOWN_REFUSALS = new Set([
  'publication_unresolved',
  'artifact_missing',
  'digest_mismatch',
  'too_large',
  'repository_changed',
]);

/** ADR-0175: the failed run as a source to continue from, as the file-source resolver reads it. */
function continueFromOf(
  s: { resolved: ResolvedSource; withheld: boolean } | null,
): ContinueFrom | null {
  if (!s) return null;
  const src = s.resolved.source;
  if (!src.eligible && !(src.refusal && SHOWN_REFUSALS.has(src.refusal.code))) return null;
  return {
    runId: s.resolved.runId,
    eligible: src.eligible,
    refusal: src.refusal,
    pin:
      src.eligible && src.terminal && src.manifestDigest
        ? {
            runId: s.resolved.runId,
            terminalSeq: src.terminal.seq,
            manifestDigest: src.manifestDigest,
          }
        : null,
    withheld: s.withheld,
    files: src.files.length,
    deletions: src.files.filter((f) => f.deleted).length,
    totalBytes: src.totalBytes,
    lastTest: src.lastTest,
  };
}

const TEST_WORDS: Record<string, string> = {
  passed: 'passed',
  failed: 'failed',
  no_tests: 'ran no tests',
  all_skipped: 'skipped every test',
  unreadable_report: 'left an unreadable report',
  missing_dependencies: 'could not run (dependencies missing)',
  timed_out: 'timed out',
  unsupported_runner: 'could not run (runner not available)',
};
/** "Its final test failed (exit 1)." in words, or "No test was recorded." */
function testSentence(t: ContinueFrom['lastTest']): string {
  if (!t) return 'No test result was recorded.';
  const what = t.source === 'pre_publish' ? 'final test before publishing' : 'last test';
  const how = t.outcome
    ? (TEST_WORDS[t.outcome] ?? t.outcome.replace(/_/g, ' '))
    : 'gave no result';
  const exit = t.exitCode !== null ? ` (exit ${t.exitCode})` : '';
  return `Its ${what} ${how}${exit}${t.afterLastWrite ? '' : ', before later changes'}.`;
}
/** "3 files (1 deleted)". */
const filesText = (c: ContinueFrom) =>
  `${c.files} ${c.files === 1 ? 'file' : 'files'}${c.deletions ? ` (${c.deletions} deleted)` : ''}`;
type Act = (kind: Kind, label: string, target: Subject) => Step['nextAction'];

/**
 * ADR-0133: the next permitted task action beside a failed coding run, from the task's current
 * state and version, the caller's role and the task's active run authorization:
 *
 * - failed, waiting for nothing: move it to Ready (the transition, held to the version read);
 * - ready (a refused dispatch restored it, or it was retried), waiting for nothing: open its run
 *   preview with the failed run's employee and the task's repository;
 * - waiting for open work with an active authorization: the authorization moves it to Ready and
 *   starts the run when that work is accepted (if the task is unchanged), so nothing else is
 *   offered but that work; without one, the work it waits for;
 * - any other state: the task itself.
 *
 * The endpoints re-check everything: a stale tab is refused (412 on the transition, one live run
 * per task on the start), so two tabs make at most one transition and one start.
 *
 * ADR-0175: when the file-source resolver finds the failed run's final files intact and
 * unpublished, the action continues from them: "Continue from this attempt" moves a failed task to
 * Ready and then opens the run preview on that attempt (`startFrom`: its terminal event and
 * manifest digest), and opens it directly for a task already Ready. The person confirms the start
 * there and the start re-checks the pin, so a newer attempt never replaces it. A waiting
 * authorization is kept and its terms said; the checklist itself starts nothing.
 */
function recoveryFor(
  role: Role,
  task: FocusTask,
  run: FailedRun,
  intent: ActiveIntent | null,
  waits: { id: string; title: string } | null,
  continueFrom: ContinueFrom | null = null,
): {
  recovery: Recovery | null;
  note: string | null;
  next: (a: Act, t: (id: string) => Subject) => Step['nextAction'];
} {
  const authorization = intent
    ? {
        intentId: intent.id,
        agentName: intent.agent_name,
        taskVersion: intent.task_version,
        expiresAt: intent.expires_at.toISOString(),
        current: intent.task_version === task.version,
        startsFrom:
          intent.start_from_run_id &&
          intent.start_from_terminal_seq !== null &&
          intent.start_from_manifest_digest
            ? {
                runId: intent.start_from_run_id,
                terminalSeq: intent.start_from_terminal_seq,
                manifestDigest: intent.start_from_manifest_digest,
              }
            : null,
      }
    : null;
  const base = {
    taskId: task.id,
    taskTitle: task.title,
    taskState: task.state as Recovery['taskState'],
    taskVersion: task.version,
    failedRunId: run.id,
    waitsFor: waits ? { taskId: waits.id, title: waits.title } : null,
    authorization,
    continueFrom,
  };
  // ADR-0175: what the failed run left, in words: the final test and the files that can be kept.
  const pin = continueFrom?.pin ?? null;
  const facts = continueFrom
    ? `${continueFrom.withheld ? 'Its publication was withheld, so nothing reached the repository. ' : ''}${testSentence(continueFrom.lastTest)} ${
        pin
          ? `Its ${filesText(continueFrom)} are recorded intact and a new run can continue from them.`
          : `Its files cannot be continued from: ${continueFrom.refusal?.message ?? 'they are not usable.'}`
      }`
    : null;
  const join = (...xs: (string | null)[]) => xs.filter(Boolean).join(' ') || null;
  const openWaits = (a: Act) =>
    a('prepare_task', `Open "${waits?.title ?? ''}", which it waits for`, {
      type: 'task',
      id: waits?.id ?? task.id,
    });
  const startable = task.state === 'failed' || task.state === 'ready';
  if (startable && waits) {
    if (!authorization)
      return {
        recovery: null,
        note: join(
          `It waits for "${waits.title}", so it cannot run again until that is accepted.`,
          facts,
        ),
        next: openWaits,
      };
    // ADR-0175: the authorization's own terms, kept as they are.
    const terms = `The authorization expires ${authorization.expiresAt.slice(0, 10)} and ${
      authorization.startsFrom
        ? authorization.startsFrom.runId === run.id
          ? 'continues from this attempt’s files'
          : `continues from the files of run ${authorization.startsFrom.runId.slice(0, 8)}`
        : 'starts a clean run'
    }.`;
    return {
      recovery: { ...base, kind: 'await_authorization', permitted: false },
      note: join(
        authorization.current
          ? `${authorization.agentName}'s start is authorized and waits for "${waits.title}". When that is accepted, the authorization moves "${task.title}" to Ready and starts the run itself; you do not need to move it.`
          : `${authorization.agentName}'s start was authorized for version ${authorization.taskVersion} of the task, which has changed since (now ${task.version}), so it will not start when "${waits.title}" is accepted. Authorize the start again on the task.`,
        authorization.current ? terms : null,
        facts,
      ),
      next: (a, t) =>
        authorization.current
          ? openWaits(a)
          : a('prepare_task', 'Authorize the start again', t(task.id)),
    };
  }
  if (task.state === 'failed') {
    const permitted = can(role, NEEDS.retry_task);
    return {
      recovery: { ...base, kind: 'move_to_ready', permitted },
      note: join(
        facts,
        authorization
          ? `Moving it to Ready changes the task, so the start authorized for ${authorization.agentName} at version ${authorization.taskVersion} will not run; start the run from its preview instead.`
          : null,
      ),
      // ADR-0175: with the attempt to continue from, the target carries what the preview opens on.
      next: (a, t) =>
        pin
          ? a('retry_task', 'Continue from this attempt', {
              type: 'task',
              id: task.id,
              agentId: run.agentId,
              ...(task.repository_id ? { repositoryId: task.repository_id } : {}),
              startFrom: pin,
            })
          : a('retry_task', 'Move task to Ready', t(task.id)),
    };
  }
  if (task.state === 'ready')
    return {
      recovery: { ...base, kind: 'start_run', permitted: can(role, NEEDS.start_run) },
      note: join(
        facts,
        pin
          ? 'It is back in Ready; the run preview opens on this attempt’s files and you confirm the start there.'
          : 'It is back in Ready; a new run can start from its preview.',
      ),
      next: (a) =>
        a('start_run', pin ? 'Continue from this attempt' : 'Open the run preview', {
          type: 'task',
          id: task.id,
          agentId: run.agentId,
          ...(task.repository_id ? { repositoryId: task.repository_id } : {}),
          ...(pin ? { startFrom: pin } : {}),
        }),
    };
  return {
    recovery: null,
    note: null,
    next: (a, t) => a('prepare_task', 'Open the task', t(task.id)),
  };
}
