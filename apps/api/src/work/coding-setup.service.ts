import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  CodingSetup,
  CodingSetupActionKind,
  CodingSetupStep,
  CodingSetupSubject,
} from '@aicos/contracts';
import { can, type Action } from '@aicos/authz';
import { DomainError, ROLES, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import {
  eligibleReviewers,
  taskReviewBasis,
  unavailableReviewers,
} from '../common/review-authority.js';

type Step = z.infer<typeof CodingSetupStep>;
type Subject = z.infer<typeof CodingSetupSubject>;
type Kind = z.infer<typeof CodingSetupActionKind>;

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
};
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
 * Guide an existing product to its first coding run (RUN-013): the prerequisites, in order, each
 * judged only on the records that exist now (application, repository and its verification,
 * GitHub connection, AI employee, execution policy, a ready task) and finally the run preview
 * itself, which runs the very checks a run start makes. Nothing is assumed or stored, so the
 * checklist resumes wherever the records are.
 */
@Injectable()
export class CodingSetupService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
  ) {}

  async project(
    scope: TenantScope,
    role: Role,
    projectId: string,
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
      return { project, apps, repos, conns, agents, tasks, first, delivery };
    });
    const { project, apps, repos, conns, agents, tasks, first, delivery } = r;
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

    // 1. an application this project owns
    const app = apps[0];
    steps.push(
      app
        ? step('application', 'Application owned by this project', {
            state: 'done',
            evidence: `This project owns ${apps.map((a) => a.name).join(', ')}.`,
            subject: { type: 'application', id: app.id },
          })
        : step('application', 'Application owned by this project', {
            state: 'todo',
            evidence: 'No application names this project as its owner.',
            nextAction: action('register_application', 'Register an application', company),
          }),
    );

    // 2.–4. repository, its verification, its connection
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
    const repo = verified.find(usable) ?? verified[0] ?? repos[0];
    if (!app)
      steps.push(
        waiting('repository_registered', 'Repository registered', 'Needs an application first.'),
      );
    else if (!repo)
      steps.push(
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
      steps.push(
        step('repository_registered', 'Repository registered', {
          state: 'done',
          evidence: `${repos.map(repoName).join(', ')} ${repos.length === 1 ? 'is' : 'are'} registered.`,
          subject: repoSubject(repo),
        }),
      );
    if (!repo)
      steps.push(
        waiting('repository_verified', 'Repository verified', 'Needs a registered repository.'),
      );
    else if (repo.verification_status === 'verified')
      steps.push(
        step('repository_verified', 'Repository verified', {
          state: 'done',
          evidence: `${repoName(repo)} was verified with its provider.`,
          observedAt: iso(repo.observed_at),
          subject: repoSubject(repo),
        }),
      );
    else
      steps.push(
        step('repository_verified', 'Repository verified', {
          state: 'todo',
          evidence:
            repo.verification_status === 'unverified'
              ? `${repoName(repo)} has never been verified.`
              : `${repoName(repo)} is ${repo.verification_status} at its provider.`,
          observedAt: iso(repo.observed_at),
          subject: repoSubject(repo),
          nextAction: action('verify_repository', 'Verify the repository', repoSubject(repo)),
        }),
      );
    if (!repo)
      steps.push(
        waiting('github_connection', 'GitHub connection active', 'Needs a registered repository.'),
      );
    else if (repo.provider === 'local_git')
      steps.push(
        step('github_connection', 'GitHub connection active', {
          state: 'not_applicable',
          evidence: `${repoName(repo)} is a local git repository; it needs no GitHub connection.`,
          subject: repoSubject(repo),
        }),
      );
    else {
      const c = connOf(repo);
      steps.push(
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
              nextAction: action('connect_github', 'Connect GitHub', company),
            }),
      );
    }

    // 5.–6. an AI employee that can change code, and a policy that lets them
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
    const agent =
      activeCoders.find((a) => policyAllows(a) && assigned.has(a.id)) ??
      activeCoders.find(policyAllows) ??
      activeCoders[0];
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

    // 7.–8. once a coding run has started, they are judged on the run that did (ADR-0094): what
    // matters next is its result and its review, not whether another task is ready now.
    const started = delivery.firstCodingRun;
    // 7. a ready task with a repository
    const repoIds = new Set(repos.map((x) => x.id));
    const withRepo = tasks.filter((t) => t.repository_id && repoIds.has(t.repository_id));
    const goodRepo = new Set(verified.filter(usable).map((x) => x.id));
    const ready = withRepo.filter((t) => t.state === 'ready');
    const task =
      ready.find((t) => goodRepo.has(t.repository_id ?? '') && t.assignee_agent_id === agent?.id) ??
      ready.find((t) => goodRepo.has(t.repository_id ?? '')) ??
      ready[0];
    const taskSubject = (id: string): Subject => ({ type: 'task', id });
    const repoOfTask = (t: (typeof tasks)[number]) => {
      const x = repos.find((y) => y.id === t.repository_id);
      return x ? repoName(x) : 'its repository';
    };
    if (started)
      steps.push(
        step('ready_task', 'A ready task with the repository', {
          state: 'done',
          evidence: `"${started.taskTitle}" was ready when its first coding run started.`,
          observedAt: iso(started.createdAt),
          subject: taskSubject(started.taskId),
        }),
      );
    else if (!repo)
      steps.push(
        waiting('ready_task', 'A ready task with the repository', 'Needs a registered repository.'),
      );
    else if (task)
      steps.push(
        step('ready_task', 'A ready task with the repository', {
          state: 'done',
          evidence: `"${task.title}" is ready and changes ${repoOfTask(task)}.`,
          subject: taskSubject(task.id),
        }),
      );
    else {
      const notReady = withRepo[0];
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
    else if (!task || !agent)
      steps.push(
        waiting(
          'run_preview',
          'Run preview is clean',
          'Needs a ready task and an AI employee who can change code.',
        ),
      );
    else {
      const p = await this.runtime.previewRun(scope, task.id, agent.id);
      const blocking = p.reasons.filter((x) => x.blocking);
      const coding = p.effectiveTools.includes(CODING_TOOL);
      const fix = (code: string | undefined): Step['nextAction'] =>
        code === 'no_model_route'
          ? action('edit_policy', 'Edit the execution policy', company)
          : code === 'task_not_ready' || code === 'dependency_open'
            ? action('prepare_task', 'Open the task', taskSubject(task.id))
            : action('configure_employee', 'Open AI employees', company);
      steps.push(
        p.ready && coding
          ? step('run_preview', 'Run preview is clean', {
              state: 'done',
              evidence: `${agent.name} can start on "${task.title}" with ${p.effectiveTools.join(', ')} on ${p.modelRoutes.join(', ')}.`,
              subject: taskSubject(task.id),
              nextAction: action('start_run', 'Start the coding run', taskSubject(task.id)),
            })
          : step('run_preview', 'Run preview is clean', {
              state: 'todo',
              evidence: blocking.length
                ? blocking.map((x) => x.message).join(' ')
                : `A run of ${agent.name} on "${task.title}" would not have ${CODING_TOOL}.`,
              subject: taskSubject(task.id),
              nextAction: fix(blocking[0]?.code),
            }),
      );
    }

    const setupDone = steps.every((s) => s.state === 'done' || s.state === 'not_applicable');
    steps.push(...this.deliverySteps(role, delivery, action, step));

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
      generatedAt: new Date().toISOString(),
    };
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
          'a.name as agentName',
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
      .select(['id', 'title', 'state', 'reviewer_user_id', 'created_by', 'version'])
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
        nextAction: action('inspect_run', 'Follow the run', { type: 'run', id: run.id }),
      });
    } else if (run.state !== 'succeeded') {
      inspect = step('inspect_result', INSPECT, {
        state: 'todo',
        evidence: `${run.agentName}'s ${replacement ?? 'coding run'} ${run.state}${
          run.failure_reason ? `: ${run.failure_reason.replace(/\.$/, '')}` : ''
        }. "${task.title}" is ${words(task.state)}.`,
        observedAt: iso(run.endedAt ?? run.createdAt),
        subject: { type: 'run', id: run.id },
        links: [evidenceLink],
        nextAction: action('inspect_run', 'Open the run', { type: 'run', id: run.id }),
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
        links: [...prLinks, evidenceLink],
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
