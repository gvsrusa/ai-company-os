import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type { RepositoryTestProfile, RunContinuation } from '@aicos/contracts';
import {
  DEFAULT_TEST_PROFILE,
  DomainError,
  TEST_RUNNERS,
  TEST_RUNNER_SPECS,
  testCommand,
  type TestRunner,
} from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;

interface Ctx {
  scope: TenantScope;
  role: string;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const manager = (role: string) => role === 'owner' || role === 'admin';
const stale = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');

const RUNNERS = TEST_RUNNERS.map((r) => ({
  runner: r,
  label: TEST_RUNNER_SPECS[r].label,
  command: testCommand(r),
  image: TEST_RUNNER_SPECS[r].image,
  offline: TEST_RUNNER_SPECS[r].offline,
}));

/**
 * Repository test profiles (ADR-0074): which fixed runner the worker runs before publishing a
 * pull request for the repository. Owners and admins choose; every member reads. No row is the
 * platform default (`node_test`, version 0). Runs snapshot the profile when they are created.
 */
@Injectable()
export class TestProfileService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async repository(trx: Trx, repositoryId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'company_id'])
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    return repo;
  }

  private async view(trx: Trx, repositoryId: string): Promise<In<typeof RepositoryTestProfile>> {
    const row = await trx
      .selectFrom('repository_test_profiles')
      .selectAll()
      .where('repository_id', '=', repositoryId)
      .executeTakeFirst();
    const runner: TestRunner = row?.runner ?? DEFAULT_TEST_PROFILE.runner;
    return {
      repositoryId,
      runner,
      command: testCommand(runner),
      image: TEST_RUNNER_SPECS[runner].image,
      timeoutSeconds: row?.timeout_seconds ?? DEFAULT_TEST_PROFILE.timeoutSeconds,
      version: row?.version ?? 0,
      updatedBy: row?.updated_by ?? null,
      updatedAt: row ? row.updated_at.toISOString() : null,
      runners: RUNNERS,
    };
  }

  async profile(scope: TenantScope, repositoryId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.repository(trx, repositoryId);
      return this.view(trx, repositoryId);
    });
  }

  /** Sets the profile (owners and admins). If-Match "0" while none is stored. */
  async putProfile(
    ctx: Ctx,
    repositoryId: string,
    expected: number,
    input: { runner: TestRunner; timeoutSeconds: number },
  ) {
    if (!manager(ctx.role))
      throw new DomainError('forbidden', "Only an owner or admin can change a repository's tests.");
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await this.repository(trx, repositoryId);
      const current = await this.view(trx, repositoryId);
      if (current.version !== expected) throw stale();
      if (current.version === 0) {
        const r = await trx
          .insertInto('repository_test_profiles')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: repo.company_id,
            repository_id: repo.id,
            runner: input.runner,
            timeout_seconds: input.timeoutSeconds,
            updated_by: ctx.scope.userId,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'repository_id']).doNothing())
          .returning('repository_id')
          .executeTakeFirst();
        // A concurrent first write won: this request's "0" is stale.
        if (!r) throw stale();
      } else {
        const r = await trx
          .updateTable('repository_test_profiles')
          .set({
            runner: input.runner,
            timeout_seconds: input.timeoutSeconds,
            updated_by: ctx.scope.userId,
            updated_at: new Date(),
          })
          .where('repository_id', '=', repo.id)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1) throw stale();
      }
      const next = await this.view(trx, repositoryId);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'repository.test_profile_updated',
        resourceType: 'repository',
        resourceId: repo.id,
        metadata: {
          from: { runner: current.runner, timeoutSeconds: current.timeoutSeconds },
          to: { runner: next.runner, timeoutSeconds: next.timeoutSeconds },
          version: next.version,
        },
        event: {
          type: 'RepositoryTestProfileUpdated',
          version: 1,
          payload: { repositoryId: repo.id, runner: next.runner, version: next.version },
        },
      });
      return next;
    });
  }

  /** The pull request a run continues from (ADR-0074), with the replacement it opened if any. */
  async continuation(scope: TenantScope, runId: string): Promise<In<typeof RunContinuation>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'feedback_transition_id'])
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const c = run.feedback_transition_id
        ? await trx
            .selectFrom('rework_continuations')
            .selectAll()
            .where('transition_id', '=', run.feedback_transition_id)
            .executeTakeFirst()
        : undefined;
      if (!c) throw notFound();
      const replacement = await trx
        .selectFrom('pull_requests')
        .select(['id', 'number', 'url'])
        .where('run_id', '=', run.id)
        .where('continues_pull_request_id', '=', c.pull_request_id)
        .executeTakeFirst();
      return {
        transitionId: c.transition_id,
        pullRequestId: c.pull_request_id,
        number: c.pr_number,
        headSha: c.head_sha,
        headBranch: c.head_branch,
        baseBranch: c.base_branch,
        pinnedBy: c.created_by,
        pinnedAt: c.created_at.toISOString(),
        replacement: replacement
          ? { pullRequestId: replacement.id, number: replacement.number, url: replacement.url }
          : null,
      };
    });
  }
}

/**
 * ADR-0074: pins the pull request a rework continues from, in the rework's transaction. The pull
 * request must be one of the task's (else 404 on the field, as if it did not exist), in the
 * task's current repository (404), open as last recorded (409) and still at the head the
 * reviewer saw (409: it moved). The worker checks the provider again before using it.
 */
export async function pinReworkContinuation(
  trx: Trx,
  ctx: { scope: TenantScope },
  task: { id: string; company_id: string; repository_id: string | null },
  transitionId: string,
  input: { pullRequestId: string; headSha: string },
): Promise<void> {
  const field = (message: string) => [{ path: 'continueFrom.pullRequestId', message }];
  const pr = await trx
    .selectFrom('pull_requests')
    .selectAll()
    .where('id', '=', input.pullRequestId)
    .where('task_id', '=', task.id)
    .executeTakeFirst();
  if (!pr || pr.repository_id !== task.repository_id)
    throw new DomainError(
      'not_found',
      "The pull request to continue from is not one of this task's, in its repository.",
      { errors: field('Not a pull request of this task.') },
    );
  if (pr.state !== 'open')
    throw new DomainError(
      'conflict',
      `Pull request #${pr.number} is ${pr.state}; only an open pull request can be continued.`,
      { errors: field(`#${pr.number} is ${pr.state}.`) },
    );
  if (pr.head_sha !== input.headSha)
    throw new DomainError(
      'conflict',
      `Pull request #${pr.number} moved to ${pr.head_sha.slice(0, 12)} since you reviewed ${input.headSha.slice(0, 12)}; review the new head first.`,
      { errors: [{ path: 'continueFrom.headSha', message: 'The pull request moved.' }] },
    );
  await trx
    .insertInto('rework_continuations')
    .values({
      tenant_id: ctx.scope.tenantId,
      company_id: task.company_id,
      task_id: task.id,
      transition_id: transitionId,
      pull_request_id: pr.id,
      repository_id: pr.repository_id,
      pr_number: pr.number,
      head_sha: pr.head_sha,
      head_branch: pr.head_branch,
      base_branch: pr.base_branch,
      base_sha: pr.base_sha,
      created_by: ctx.scope.userId,
    })
    .execute();
}
