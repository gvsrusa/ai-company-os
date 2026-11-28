import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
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
      return { project, apps, repos, conns, agents, tasks, first };
    });
    const { project, apps, repos, conns, agents, tasks, first } = r;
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
    ): Step => ({ key, title, observedAt: null, subject: null, nextAction: null, ...s });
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
    if (!repo)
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
    if (!task || !agent)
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

    return {
      projectId,
      companyId,
      steps,
      ready: steps.every((s) => s.state === 'done' || s.state === 'not_applicable'),
      firstSuccessfulRun: first
        ? {
            id: first.id,
            taskId: first.task_id,
            endedAt: (first.ended_at ?? first.created_at).toISOString(),
          }
        : null,
      generatedAt: new Date().toISOString(),
    };
  }
}
