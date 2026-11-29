import type { Selectable, Transaction } from 'kysely';
import { DomainError, TEST_RUNNER_SPECS, testProfileOf } from '@aicos/domain';
import type { AgentsTable, DB as Schema, TasksTable } from '@aicos/database';

type Trx = Transaction<Schema>;

export type BaselineStaleReason =
  | 'head_moved'
  | 'profile_changed'
  | 'runner_image_changed'
  | 'other_repository'
  | 'other_environment';
export type BaselineUnavailableReason = 'not_passing' | 'head_unreadable' | 'continuation';

const stale = (reason: BaselineStaleReason, detail: string, extra: Record<string, unknown> = {}) =>
  new DomainError('baseline_start_stale', detail, { reason, ...extra });
const unavailable = (reason: BaselineUnavailableReason, detail: string) =>
  new DomainError('baseline_start_unavailable', detail, { reason });

/**
 * ADR-0128: the baseline check a run is to start from, re-checked inside the start transaction
 * (the caller holds the task row lock). Only the check id comes from the request; every fact is
 * the check's own row, read under the tenant's RLS (another tenant's check is not found):
 *
 * - it completed and its report passed;
 * - it tested the task's current repository, on the employee's execution environment (the
 *   platform worker, or the same private pool);
 * - its profile is the repository's profile now (read under a share lock, so a concurrent change
 *   waits for, or beats, this start) and its runner image is the one that profile runs now;
 * - the provider head read just before the transaction is the tested commit (unreadable: refused);
 * - the run would not continue a reviewed pull request (that keeps its own base selection).
 *
 * The database re-checks the check's outcome, repository, pool and profile on insert and fills
 * the pinned commit itself. Returns the check row.
 */
export async function assertTestedBaseline(
  trx: Trx,
  task: Selectable<TasksTable>,
  agent: Selectable<AgentsTable>,
  input: { checkId: string; observedHeadSha: string | null },
) {
  const c = await trx
    .selectFrom('repository_baseline_checks')
    .selectAll()
    .where('id', '=', input.checkId)
    .where('company_id', '=', task.company_id)
    .executeTakeFirst();
  if (!c)
    throw new DomainError('not_found', 'The baseline check was not found for this task.', {
      errors: [{ path: 'baselineCheckId', message: 'not a baseline check of this company' }],
    });
  const short = c.commit_sha.slice(0, 12);
  const report = c.report as { outcome?: string; passed?: boolean } | null;
  if (c.status !== 'completed' || report?.outcome !== 'passed' || report.passed !== true)
    throw unavailable(
      'not_passing',
      c.status === 'completed'
        ? `The baseline check of ${short} did not pass, so there is no tested baseline to start from. Start the run without it, or fix the tests first.`
        : `The baseline check of ${short} has not completed, so there is no tested baseline to start from.`,
    );
  if (c.repository_id !== task.repository_id)
    throw stale(
      'other_repository',
      'The baseline check tested another repository than the task’s. Check the task’s repository, then start again.',
    );
  if (c.worker_pool_id !== agent.worker_pool_id)
    throw stale(
      'other_environment',
      `The baseline check ran on ${c.worker_pool_id ? 'a private worker pool' : 'the platform worker'}, and ${agent.name} runs on ${agent.worker_pool_id ? 'a private worker pool' : 'the platform worker'}${c.worker_pool_id && agent.worker_pool_id ? ' that is another pool' : ''}. Check on the employee’s environment, then start again.`,
    );
  const cur = await trx
    .selectFrom('repository_test_profiles')
    .select(['runner', 'version', 'timeout_seconds'])
    .where('repository_id', '=', c.repository_id)
    .forShare()
    .executeTakeFirst();
  const now = testProfileOf(
    cur ? { runner: cur.runner, version: cur.version, timeoutSeconds: cur.timeout_seconds } : null,
  );
  const tested = testProfileOf(c.test_profile);
  if (tested.runner !== now.runner || tested.version !== now.version)
    throw stale(
      'profile_changed',
      `The repository’s test profile changed since the baseline check (version ${tested.version}, now ${now.version}). Check again, then start.`,
    );
  if (c.runner_image !== TEST_RUNNER_SPECS[now.runner].image)
    throw stale(
      'runner_image_changed',
      'The test runner image changed since the baseline check. Check again, then start.',
    );
  if (input.observedHeadSha === null)
    throw unavailable(
      'head_unreadable',
      `GitHub did not report the head of ${c.owner_name}/${c.repo_name} right now, so the tested baseline could not be confirmed; nothing was started. Try again shortly.`,
    );
  if (input.observedHeadSha !== c.commit_sha)
    throw stale(
      'head_moved',
      `${c.default_branch} moved from the tested ${short} to ${input.observedHeadSha.slice(0, 12)}; nothing was started. Check the new head, or start without a tested baseline.`,
      { testedSha: c.commit_sha, headSha: input.observedHeadSha },
    );
  // A rework that continues a reviewed pull request starts at that pull request's head: the
  // run's feedback is the latest send-back (as createRun picks it), with or without a continuation.
  const latest = await trx
    .selectFrom('task_transitions as t')
    .leftJoin('rework_continuations as rc', 'rc.transition_id', 't.id')
    .select(['t.id', 'rc.transition_id as continued'])
    .where('t.task_id', '=', task.id)
    .where('t.from_state', '=', 'in_review')
    .where('t.to_state', '=', 'ready')
    .orderBy('t.created_at', 'desc')
    .orderBy('t.id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (latest?.continued)
    throw unavailable(
      'continuation',
      'This rework continues the pull request the reviewer saw, so it starts from that pull request, not from a tested baseline.',
    );
  return c;
}
