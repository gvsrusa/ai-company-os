import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { WorkflowIdReusePolicy, type Client } from '@temporalio/client';
import type { BaselineCheck, BaselineCheckSelection } from '@aicos/contracts';
import { signEnvelope } from '@aicos/agent-runtime';
import { can } from '@aicos/authz';
import {
  DomainError,
  poolOnline,
  testCommand,
  testProfileOf,
  TEST_RUNNER_SPECS,
  type Role,
  type TestProfileSnapshot,
} from '@aicos/domain';
import {
  withTenantTx,
  type DB as Schema,
  type RepositoryBaselineChecksTable,
  type RepositoriesTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER, TEMPORAL } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import { EngineeringService } from './engineering.service.js';

type Trx = Transaction<Schema>;
type Check = z.infer<typeof BaselineCheck>;
type Selection = z.infer<typeof BaselineCheckSelection>;
type Row = Selectable<RepositoryBaselineChecksTable>;
type Sel = Awaited<ReturnType<BaselineCheckService['selection']>>;

interface Ctx {
  scope: TenantScope;
  role: Role;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const profileChanged = () =>
  new DomainError(
    'precondition_failed',
    'The repository’s test profile changed since it was shown. Review it, then check again.',
  );
const LOST = 'The check did not finish before its deadline; the worker running it was lost.';
const unavailable = (detail: string) => new DomainError('baseline_check_unavailable', detail);
/** A selection shows the end of the log; the check itself carries all of it. */
const SELECTION_LOG_CHARS = 16_000;

export const baselineWorkflowId = (checkId: string) => `baseline-check-${checkId}`;

const profileView = (p: TestProfileSnapshot, image: string) => ({
  runner: p.runner,
  version: p.version,
  timeoutSeconds: p.timeoutSeconds,
  command: testCommand(p.runner),
  image,
});

function view(r: Row, logChars?: number): Check {
  const p = testProfileOf(r.test_profile);
  const log = r.log ?? null;
  const cut = log !== null && logChars !== undefined && log.length > logChars;
  return {
    id: r.id,
    taskId: r.task_id,
    agentId: r.agent_id,
    repositoryId: r.repository_id,
    repositoryName: `${r.owner_name}/${r.repo_name}`,
    defaultBranch: r.default_branch,
    commitSha: r.commit_sha,
    profile: profileView(p, r.runner_image),
    execution: r.execution,
    workerPoolId: r.worker_pool_id,
    status: r.status,
    report: (r.report as Check['report']) ?? null,
    logSha256: r.log_sha256,
    log: cut ? log.slice(-logChars) : log,
    logTruncated: cut,
    failureReason: r.failure_reason,
    requestedBy: r.requested_by,
    createdAt: r.created_at.toISOString(),
    deadlineAt: r.deadline_at.toISOString(),
    startedAt: r.started_at ? r.started_at.toISOString() : null,
    finishedAt: r.finished_at ? r.finished_at.toISOString() : null,
  };
}

/**
 * Baseline checks (ADR-0118): before the first coding run, a person runs the repository's test
 * profile against the unmodified default-branch head, on the execution environment of the AI
 * employee they selected (the platform worker or that employee's private pool), and sees the
 * outcome, the test count and the log before any model call is spent.
 *
 * The request binds every input at once: the repository (as recorded), the head commit the
 * provider reports now, the test profile (snapshotted by the database), the runner image and the
 * platform or pool. A later change of the branch, the profile or the selection never changes a
 * check; it only makes it stale for the selection. A check creates no run, pull request, task
 * transition or evidence, and a failing baseline blocks nothing.
 */
@Injectable()
export class BaselineCheckService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TEMPORAL) private readonly temporal: Client,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly log: Logger,
    @Inject(EngineeringService) private readonly engineering: EngineeringService,
  ) {}

  /**
   * The task, its repository and connection, and the employee's execution environment.
   * `repositoryId` (ADR-0139): a repository proposed for the task but not attached yet (the
   * plan launch preview); the caller checks that it may be attached.
   */
  private async selection(trx: Trx, taskId: string, agentId: string, repositoryId?: string) {
    const task = await trx
      .selectFrom('tasks')
      .select(['id', 'company_id', 'project_id', 'repository_id', 'state', 'title'])
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (!task) throw notFound();
    const agent = await trx
      .selectFrom('agents')
      .select(['id', 'company_id', 'status', 'worker_pool_id'])
      .where('id', '=', agentId)
      .executeTakeFirst();
    // An employee of another company (or tenant) is not part of this task's selection.
    if (!agent || agent.company_id !== task.company_id)
      throw new DomainError('not_found', 'The AI employee was not found in this company.', {
        errors: [{ path: 'agentId', message: 'not an AI employee of the task’s company' }],
      });
    const repositoryOf = repositoryId ?? task.repository_id;
    const repo = repositoryOf
      ? await trx
          .selectFrom('repositories')
          .selectAll()
          .where('id', '=', repositoryOf)
          .where('company_id', '=', task.company_id)
          .executeTakeFirst()
      : undefined;
    if (!repo) throw unavailable('The task names no repository, so there is nothing to test.');
    const conn = repo.connection_id
      ? await trx
          .selectFrom('connections')
          .select(['id', 'provider', 'status', 'credential_ref'])
          .where('id', '=', repo.connection_id)
          .executeTakeFirst()
      : undefined;
    const pool = agent.worker_pool_id
      ? await trx
          .selectFrom('worker_pools')
          .select(['id', 'name', 'status', 'last_seen_at'])
          .where('id', '=', agent.worker_pool_id)
          .executeTakeFirst()
      : undefined;
    const profile = await trx
      .selectFrom('repository_test_profiles')
      .select(['runner', 'version', 'timeout_seconds'])
      .where('repository_id', '=', repo.id)
      .executeTakeFirst();
    const snapshot = testProfileOf(
      profile
        ? {
            runner: profile.runner,
            version: profile.version,
            timeoutSeconds: profile.timeout_seconds,
          }
        : null,
    );
    const name = `${repo.owner_name}/${repo.repo_name}`;
    const reason = ((): string | null => {
      if (task.state === 'accepted' || task.state === 'cancelled')
        return `The task is ${task.state}; choose an open task.`;
      if (agent.status === 'retired') return 'The AI employee is retired.';
      if (repo.provider !== 'github')
        return `${name} is a local git repository; baseline checks download a GitHub repository into the sandbox.`;
      if (repo.verification_status !== 'verified')
        return `${name} is ${repo.verification_status === 'unverified' ? 'not verified' : repo.verification_status} at its provider; verify it first.`;
      if (!conn || conn.provider !== 'github' || conn.status !== 'active' || !conn.credential_ref)
        return `${name} has no active GitHub connection.`;
      if (agent.worker_pool_id) {
        if (!this.env.POOLS_ENABLED)
          return 'Private worker pools are disabled on this deployment, so the AI employee’s pool cannot run the check.';
        if (!pool || pool.status !== 'active')
          return 'The AI employee’s private worker pool is revoked.';
      }
      return null;
    })();
    return { task, agent, repo, conn, pool, snapshot, name, reason };
  }

  /** The latest check of this repository on this execution environment (any task, any employee). */
  private latest(trx: Trx, repositoryId: string, poolId: string | null) {
    let q = trx
      .selectFrom('repository_baseline_checks')
      .selectAll()
      .where('repository_id', '=', repositoryId);
    q =
      poolId === null
        ? q.where('worker_pool_id', 'is', null)
        : q.where('worker_pool_id', '=', poolId);
    // ADR-0123: overdue by the database's clock (the same clock as the deadline), never the API's.
    return q
      .select(sql<boolean>`status IN ('queued','running') AND deadline_at <= now()`.as('overdue'))
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /** The provider's current head of the repository's default branch, or null when unreadable. */
  private async head(scope: TenantScope, repo: Selectable<RepositoriesTable>) {
    try {
      return await withTenantTx(this.db, scope, async (trx) => {
        const { service } = await this.engineering.repositoryClient(trx, scope.tenantId, repo);
        return service.getRepository(repo.owner_name, repo.repo_name);
      });
    } catch (e) {
      this.log.debug({ err: e, repositoryId: repo.id }, 'baseline check: head not read');
      return null;
    }
  }

  async selectionView(
    scope: TenantScope,
    role: Role,
    taskId: string,
    agentId: string,
    /** ADR-0139: preview a repository proposed for the task instead of the attached one. */
    repositoryId?: string,
  ): Promise<Selection> {
    const s = await withTenantTx(this.db, scope, async (trx) => {
      const sel = await this.selection(trx, taskId, agentId, repositoryId);
      const latest = await this.latest(trx, sel.repo.id, sel.agent.worker_pool_id);
      return { ...sel, latest };
    });
    const image = TEST_RUNNER_SPECS[s.snapshot.runner].image;
    // ADR-0123: the head is read whenever a request could be made or a completed check is to be
    // judged; an unreadable head (GitHub unreachable, connection gone) is null, never "current".
    const head =
      s.reason === null || s.latest?.status === 'completed' ? await this.head(scope, s.repo) : null;
    const latest = s.latest ? view(s.latest, SELECTION_LOG_CHARS) : null;
    const stale: Selection['stale'] = [];
    let freshness: Selection['freshness'] = null;
    if (latest) {
      if (
        latest.profile.version !== s.snapshot.version ||
        latest.profile.runner !== s.snapshot.runner
      )
        stale.push('profile_changed');
      if (latest.profile.image !== image) stale.push('runner_image_changed');
      if (head && head.headSha !== latest.commitSha) stale.push('head_moved');
      // Outcome, freshness and pool availability stay apart: a failing suite can be current.
      if (latest.status === 'completed')
        freshness = stale.length ? 'stale' : head ? 'current' : 'unverified';
    }
    const poolReason =
      s.reason === null && s.pool && !poolOnline(s.pool.last_seen_at, new Date())
        ? 'The AI employee’s private worker pool has not been seen recently; start it and try again.'
        : null;
    return {
      taskId: s.task.id,
      agentId: s.agent.id,
      repositoryId: s.repo.id,
      repositoryName: s.name,
      execution: s.agent.worker_pool_id ? 'pool' : 'platform',
      workerPoolId: s.agent.worker_pool_id,
      workerPoolName: s.pool?.name ?? null,
      profile: profileView(s.snapshot, image),
      headSha: head?.headSha ?? null,
      unavailable: s.reason ?? poolReason,
      latest,
      overdue: s.latest?.overdue === true,
      freshness,
      current: freshness === 'current',
      stale,
      canRequest: can(role, 'run.start'),
    };
  }

  /**
   * ADR-0128: the default-branch head the provider reports now for the repository a check
   * tested, read with the platform's connection just before a run starts from that check; null
   * when it cannot be read (a start then refuses). 404 for a check the caller cannot see.
   */
  async observedHead(scope: TenantScope, checkId: string): Promise<string | null> {
    const repo = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('repository_baseline_checks as c')
        .innerJoin('repositories as r', 'r.id', 'c.repository_id')
        .selectAll('r')
        .where('c.id', '=', checkId)
        .executeTakeFirst(),
    );
    if (!repo)
      throw new DomainError('not_found', 'The baseline check was not found for this task.', {
        errors: [{ path: 'baselineCheckId', message: 'not a baseline check of this organization' }],
      });
    return (await this.head(scope, repo))?.headSha ?? null;
  }

  async get(scope: TenantScope, checkId: string): Promise<Check> {
    const r = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('repository_baseline_checks')
        .selectAll()
        .where('id', '=', checkId)
        .executeTakeFirst(),
    );
    if (!r) throw notFound();
    return view(r);
  }

  /**
   * What every request (and recovery) checks before reading the provider: the selection can run a
   * check, the pool is online, and the profile is the version the person saw (412).
   */
  private assertRequestable(s: Sel, profileVersion: number) {
    if (s.reason) throw unavailable(s.reason);
    const conn = s.conn;
    if (!conn) throw unavailable(`${s.name} has no active GitHub connection.`);
    if (s.pool && !poolOnline(s.pool.last_seen_at, new Date()))
      throw new DomainError(
        'pool_offline',
        'The AI employee’s private worker pool has not been seen recently; start it and try again.',
      );
    if (s.snapshot.version !== profileVersion) throw profileChanged();
    return conn;
  }

  /** The commit is pinned now, with the platform's read of the repository's connection. */
  private async pin(scope: TenantScope, s: Sel) {
    try {
      return await withTenantTx(this.db, scope, async (trx) => {
        const { service } = await this.engineering.repositoryClient(trx, scope.tenantId, s.repo);
        return service.getRepository(s.repo.owner_name, s.repo.repo_name);
      });
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError(
        'not_ready',
        `GitHub did not report the head of ${s.name} right now; nothing was queued. Try again shortly.`,
      );
    }
  }

  /** Re-reads the profile under a share lock: a concurrent change waits for (or beats) this. */
  private async lockProfile(trx: Trx, s: Sel, profileVersion: number) {
    const cur = await trx
      .selectFrom('repository_test_profiles')
      .select(['version'])
      .where('repository_id', '=', s.repo.id)
      .forShare()
      .executeTakeFirst();
    if ((cur?.version ?? 0) !== profileVersion) throw profileChanged();
  }

  /** Inserts the check of the selection at the pinned head, with its audit record. */
  private async insertCheck(
    trx: Trx,
    ctx: Ctx,
    s: Sel,
    conn: { id: string },
    info: { defaultBranch: string; headSha: string },
  ): Promise<Row> {
    let inserted: Row;
    try {
      inserted = await trx
        .insertInto('repository_baseline_checks')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: s.task.company_id,
          project_id: s.task.project_id,
          task_id: s.task.id,
          agent_id: s.agent.id,
          repository_id: s.repo.id,
          connection_id: conn.id,
          owner_name: s.repo.owner_name,
          repo_name: s.repo.repo_name,
          default_branch: info.defaultBranch,
          commit_sha: info.headSha,
          runner_image: TEST_RUNNER_SPECS[s.snapshot.runner].image,
          execution: s.agent.worker_pool_id ? 'pool' : 'platform',
          worker_pool_id: s.agent.worker_pool_id,
          requested_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new DomainError(
          'baseline_check_in_progress',
          `A baseline check of ${s.name} on this execution environment is still running; wait for its result.`,
        );
      throw e;
    }
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'repository.baseline_check_requested',
      resourceType: 'repository_baseline_check',
      resourceId: inserted.id,
      metadata: {
        repositoryId: s.repo.id,
        taskId: s.task.id,
        agentId: s.agent.id,
        commitSha: inserted.commit_sha,
        profileVersion: testProfileOf(inserted.test_profile).version,
        execution: inserted.execution,
        workerPoolId: inserted.worker_pool_id,
      },
      event: {
        type: 'RepositoryBaselineCheckRequested',
        version: 1,
        payload: { id: inserted.id, repositoryId: s.repo.id },
      },
    });
    return inserted;
  }

  /** Starts the check's workflow; a check that could not be dispatched fails visibly. */
  private async dispatch(ctx: Ctx, row: Row): Promise<Check> {
    const p = testProfileOf(row.test_profile);
    const token = signEnvelope(
      {
        runId: row.id,
        tenantId: ctx.scope.tenantId,
        exp: Math.floor(row.deadline_at.getTime() / 1000) + 3600,
      },
      this.env.WORKER_ENVELOPE_KEY,
    );
    try {
      await this.temporal.workflow.start('baselineCheck', {
        taskQueue: this.env.TEMPORAL_PLANNING_TASK_QUEUE ?? this.env.SPEND_LEDGER_TASK_QUEUE,
        workflowId: baselineWorkflowId(row.id),
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        args: [token, p.timeoutSeconds],
        workflowExecutionTimeout: `${p.timeoutSeconds + 900} seconds`,
      });
    } catch (e) {
      this.log.error({ err: e, checkId: row.id }, 'baseline check dispatch failed');
      const failed = await withTenantTx(this.db, ctx.scope, (trx) =>
        trx
          .updateTable('repository_baseline_checks')
          .set({
            status: 'failed',
            failure_reason: 'The worker service could not be reached; nothing ran. Try again.',
            finished_at: new Date(),
          })
          .where('id', '=', row.id)
          .where('status', '=', 'queued')
          .returningAll()
          .executeTakeFirst(),
      );
      return view(failed ?? row);
    }
    return view(row);
  }

  /**
   * Requests a check of the selection. `profileVersion` is the version the person saw (If-Match):
   * a profile changed since is 412, so the person never queues a check of a profile they did not
   * read. One open check per repository and execution environment (409).
   */
  async request(ctx: Ctx, taskId: string, agentId: string, profileVersion: number): Promise<Check> {
    const s = await withTenantTx(this.db, ctx.scope, (trx) => this.selection(trx, taskId, agentId));
    const conn = this.assertRequestable(s, profileVersion);
    const info = await this.pin(ctx.scope, s);
    const row = await withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.lockProfile(trx, s, profileVersion);
      // An open check past its deadline never finished (the worker was lost): fail it visibly so
      // the repository can be checked again.
      await trx
        .updateTable('repository_baseline_checks')
        .set({ status: 'failed', failure_reason: LOST, finished_at: new Date() })
        .where('repository_id', '=', s.repo.id)
        .where('status', 'in', ['queued', 'running'])
        .where('deadline_at', '<=', sql<Date>`now()`)
        .execute();
      return this.insertCheck(trx, ctx, s, conn, info);
    });
    return this.dispatch(ctx, row);
  }

  /**
   * ADR-0123: recovers the selection's latest check after its worker was lost. Exactly that check
   * is failed, and only while it is still open and past its deadline by the database's clock, in
   * the same transaction that re-checks the profile version and queues the replacement (the
   * insert policy re-checks the caller's role). A late completion by the worker, another recovery
   * or a plain request is serialized on the check's row: exactly one of them wins, and every
   * loser changes nothing (409). A check of another repository or execution environment than the
   * selection's is not found here.
   */
  async recover(
    ctx: Ctx,
    taskId: string,
    agentId: string,
    checkId: string,
    profileVersion: number,
  ): Promise<{ expired: Check; replacement: Check }> {
    const s = await withTenantTx(this.db, ctx.scope, (trx) => this.selection(trx, taskId, agentId));
    const target = async (trx: Trx) => {
      let q = trx
        .selectFrom('repository_baseline_checks')
        .selectAll()
        .select(sql<boolean>`deadline_at <= now()`.as('past_deadline'))
        .where('id', '=', checkId)
        .where('repository_id', '=', s.repo.id);
      q = s.agent.worker_pool_id
        ? q.where('worker_pool_id', '=', s.agent.worker_pool_id)
        : q.where('worker_pool_id', 'is', null);
      const c = await q.executeTakeFirst();
      if (!c) throw notFound();
      return c;
    };
    const refuse = (c: Row & { past_deadline: boolean }) => {
      if (c.status === 'completed' || c.status === 'failed')
        return new DomainError(
          'baseline_check_already_finished',
          c.status === 'completed'
            ? 'The check finished after all; its result is shown now and nothing was queued.'
            : 'The check already ended (it was recovered or failed); nothing was queued.',
          { checkId: c.id, status: c.status },
        );
      return new DomainError(
        'baseline_check_in_progress',
        `The check is still within its deadline (${c.deadline_at.toISOString()}); wait for its result.`,
        { checkId: c.id, deadlineAt: c.deadline_at.toISOString() },
      );
    };
    // Cheap refusals first, before the provider is asked for the head.
    const before = await withTenantTx(this.db, ctx.scope, target);
    if (before.status === 'completed' || before.status === 'failed' || !before.past_deadline)
      throw refuse(before);
    const conn = this.assertRequestable(s, profileVersion);
    const info = await this.pin(ctx.scope, s);
    const { expired, replacement } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.lockProfile(trx, s, profileVersion);
      // The conditional transition on the exact check: it waits for a concurrent writer of the
      // row and re-evaluates, so a completed or already recovered check is never overwritten.
      const expired = await trx
        .updateTable('repository_baseline_checks')
        .set({ status: 'failed', failure_reason: LOST, finished_at: new Date() })
        .where('id', '=', checkId)
        .where('status', 'in', ['queued', 'running'])
        .where('deadline_at', '<=', sql<Date>`now()`)
        .returningAll()
        .executeTakeFirst();
      if (!expired) throw refuse(await target(trx));
      const replacement = await this.insertCheck(trx, ctx, s, conn, info);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'repository.baseline_check_recovered',
        resourceType: 'repository_baseline_check',
        resourceId: expired.id,
        metadata: {
          repositoryId: s.repo.id,
          previousStatus: before.status,
          deadlineAt: expired.deadline_at.toISOString(),
          replacementId: replacement.id,
        },
        event: {
          type: 'RepositoryBaselineCheckRecovered',
          version: 1,
          payload: { id: expired.id, replacementId: replacement.id, repositoryId: s.repo.id },
        },
      });
      return { expired, replacement };
    });
    return { expired: view(expired), replacement: await this.dispatch(ctx, replacement) };
  }
}
