import { ApplicationFailure } from '@temporalio/common';
import type { Kysely } from 'kysely';
import { withRunTx, type DB } from '@aicos/database';
import type { WorkEnvelope } from '@aicos/agent-runtime';

/**
 * The run's effect fence on the worker side (ADR-0092). The database decides (run_effect_fence,
 * under run_effect_lock): every model-call reservation, pool job, tool effect and publication of
 * a task run is authorized in its own committed transaction, and refused once cancellation was
 * requested or the run's deadline passed. These helpers turn a refusal into a non-retryable
 * failure the workflow maps to an outcome (cancelled / budget_exhausted).
 */
export const RUN_CANCEL_REQUESTED = 'RunCancelRequested';
export const RUN_DEADLINE_PASSED = 'RunDeadlinePassed';
export const RUN_EFFECT_REFUSED = 'RunEffectRefused';
export const FENCE_FAILURES = [RUN_CANCEL_REQUESTED, RUN_DEADLINE_PASSED, RUN_EFFECT_REFUSED];

const messageOf = (e: unknown) =>
  typeof (e as { message?: unknown } | null)?.message === 'string'
    ? (e as { message: string }).message
    : '';

/** The fence's refusal as a non-retryable failure, or null when `e` is something else. */
export function fenceFailure(e: unknown): ApplicationFailure | null {
  if (e instanceof ApplicationFailure && FENCE_FAILURES.includes(e.type ?? '')) return e;
  const m = /\b(run_cancel_requested|run_deadline_passed|run_effect_refused): ([^\n]*)/.exec(
    messageOf(e),
  );
  if (!m) return null;
  const type =
    m[1] === 'run_cancel_requested'
      ? RUN_CANCEL_REQUESTED
      : m[1] === 'run_deadline_passed'
        ? RUN_DEADLINE_PASSED
        : RUN_EFFECT_REFUSED;
  return ApplicationFailure.nonRetryable(`${m[1]}: ${m[2]}`.slice(0, 500), type);
}

/** Rethrows a fence refusal as its failure; anything else unchanged. */
export async function fenced<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw fenceFailure(e) ?? e;
  }
}

export const cancelRequested = () =>
  ApplicationFailure.nonRetryable(
    'run_cancel_requested: cancellation of this run was requested; no further effect is authorized',
    RUN_CANCEL_REQUESTED,
  );

export const deadlinePassed = (deadline: Date) =>
  ApplicationFailure.nonRetryable(
    `run_deadline_passed: the run's time limit ended at ${deadline.toISOString()}; no further effect is authorized`,
    RUN_DEADLINE_PASSED,
  );

/** Milliseconds left before the run's deadline (Infinity for a run without one). */
export const remainingMs = (deadline: Date | null, now = Date.now()) =>
  deadline ? deadline.getTime() - now : Number.POSITIVE_INFINITY;

/** Bounds a call's timeout by the time left before the deadline (at least 1 ms). */
export const boundedTimeout = (timeoutMs: number, deadline: Date | null, now = Date.now()) =>
  Math.max(1, Math.min(timeoutMs, remainingMs(deadline, now)));

/** Model-safe identifier for the authorization record (tool names come from model output). */
const effectName = (name: string) => name.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) || 'tool';

/**
 * Authorizes one tool effect or publication of the current run and commits before returning, so
 * the effect itself runs only after the authorization is durable. Idempotent per (kind, seq): a
 * retried activity whose effect was already authorized may finish it.
 */
export async function authorizeEffect(
  db: Kysely<DB>,
  env: WorkEnvelope,
  a: { kind: 'tool' | 'publication'; seq: number; name: string },
): Promise<'authorized' | 'existing'> {
  return fenced(() =>
    withRunTx(db, env, async (trx) => {
      const existing = await trx
        .selectFrom('run_effect_authorizations')
        .select('id')
        .where('run_id', '=', env.runId)
        .where('kind', '=', a.kind)
        .where('seq', '=', a.seq)
        .executeTakeFirst();
      if (existing) return 'existing' as const;
      const run = await trx
        .selectFrom('agent_runs')
        .select('company_id')
        .where('id', '=', env.runId)
        .executeTakeFirst();
      if (!run)
        throw ApplicationFailure.nonRetryable('run not found for this envelope', 'RunNotFound');
      await trx
        .insertInto('run_effect_authorizations')
        .values({
          tenant_id: env.tenantId,
          company_id: run.company_id,
          run_id: env.runId,
          seq: a.seq,
          kind: a.kind,
          name: effectName(a.name),
        })
        .execute();
      return 'authorized' as const;
    }),
  );
}
