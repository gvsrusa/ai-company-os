import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  endRunOnce,
  LIVE_RUN_STATES,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import type {
  RUN_ABANDON_BLOCKERS,
  RunAbandonment,
  RunAbandonmentReview,
  RunAbandonRequest,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { MODEL_STEP_SEQS } from '@aicos/agent-runtime';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { Ctx } from './runtime.service.js';
import { abandonmentView, moveTaskIfCurrentRun } from './run-outcome.reconciler.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Blocker = (typeof RUN_ABANDON_BLOCKERS)[number];

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(6).replace(/0{1,4}$/, '')}`;
const isLive = (state: string) => (LIVE_RUN_STATES as readonly string[]).includes(state);

const OBSERVED: Record<'NOT_FOUND' | 'UNREACHABLE', string> = {
  NOT_FOUND: 'the execution service has no history of its workflow',
  UNREACHABLE: 'the execution service could not be reached',
};

/**
 * An owner closes a fenced task run whose outcome is unknown (ADR-0097).
 *
 * ADR-0093 leaves a run open when the execution service is unreachable or has no history of its
 * workflow. Once the run's cancellation fence is committed (ADR-0092), nothing new can start, so
 * an owner may close it: the review shows the last observation (and its revision), the
 * cancellation, the effects recorded and the calls never settled; the closure is bound to the
 * run and that revision and rechecks both under the run's effect lock and row lock, in one
 * transaction that:
 *
 * - ends the run failed through the conditional terminal write shared with the worker and the
 *   reconciler (`endRunOnce`), so only one of them can win;
 * - records the decision (who, why, the observation and cancellation it confirmed, the calls
 *   still unsettled) apart from the observation, which stays unknown;
 * - turns every still-held model-spend hold into an ambiguous one, counted in full, and cancels
 *   an open pool job;
 * - writes the one terminal event and moves the task to failed only while this run is still the
 *   task's latest and the task still runs it.
 *
 * It never says a remote request was undone or cost nothing, and never starts, retries or
 * replaces a workflow: retrying the task starts a distinct run. Events and provider evidence of
 * work authorized before the fence stay accepted afterwards.
 */
@Injectable()
export class RunAbandonService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private static async facts(trx: Trx, runId: string) {
    const [check, cancellation, calls, effects, events, unsettled, decision, role] =
      await Promise.all([
        trx
          .selectFrom('run_outcome_checks')
          .select(['state', 'workflow_status', 'detail', 'checks', 'last_checked_at', 'revision'])
          .where('run_id', '=', runId)
          .executeTakeFirst(),
        trx
          .selectFrom('run_cancellations')
          .select(['state'])
          .where('run_id', '=', runId)
          .executeTakeFirst(),
        trx
          .selectFrom('model_spend_reservations')
          .select(sql<string>`count(*)`.as('n'))
          .where('agent_run_id', '=', runId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('run_effect_authorizations')
          .select([
            sql<string>`count(*) FILTER (WHERE kind = 'tool')`.as('tools'),
            sql<string>`count(*) FILTER (WHERE kind = 'publication')`.as('publications'),
          ])
          .where('run_id', '=', runId)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('run_events')
          .select([sql<string>`count(*)`.as('n'), sql<Date | null>`max(created_at)`.as('last')])
          .where('run_id', '=', runId)
          .executeTakeFirstOrThrow(),
        // What stays counted in full after closing: holds never settled, with a positive amount.
        trx
          .selectFrom('model_spend_reservations')
          .select([
            sql<string>`count(*)`.as('n'),
            sql<string>`coalesce(sum(reserved_micros), 0)`.as('micros'),
          ])
          .where('agent_run_id', '=', runId)
          .where('state', 'in', ['held', 'ambiguous'])
          .where(sql<boolean>`reserved_micros > 0`)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('run_abandonments')
          .selectAll()
          .where('run_id', '=', runId)
          .executeTakeFirst(),
        sql<{
          role: string | null;
        }>`SELECT auth.membership_role(auth.current_tenant_id()) AS role`.execute(trx),
      ]);
    return {
      check,
      cancellation,
      calls: Number(calls.n),
      effects: { tools: Number(effects.tools), publications: Number(effects.publications) },
      events: { n: Number(events.n), last: events.last ? new Date(events.last) : null },
      unsettled: { calls: Number(unsettled.n), micros: Number(unsettled.micros) },
      decision: decision ?? null,
      role: role.rows[0]?.role ?? null,
    };
  }

  /** What an owner reviews before closing the run (members and auditors read it too). */
  async review(scope: TenantScope, runId: string): Promise<In<typeof RunAbandonmentReview>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'state', 'cancel_requested_at', 'cancel_requested_by'])
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const f = await RunAbandonService.facts(trx, runId);
      const blockers: Blocker[] = [];
      if (!isLive(run.state)) blockers.push('run_ended');
      if (!run.cancel_requested_at) blockers.push('not_fenced');
      if (f.check?.state !== 'unknown') blockers.push('outcome_not_unknown');
      if (f.role !== 'owner') blockers.push('not_owner');
      return {
        runId,
        runState: run.state,
        eligible: blockers.length === 0,
        blockers,
        observation: f.check
          ? {
              state: f.check.state,
              workflowStatus: f.check.workflow_status,
              detail: f.check.detail,
              checks: f.check.checks,
              lastCheckedAt: f.check.last_checked_at?.toISOString() ?? null,
              revision: f.check.revision,
            }
          : null,
        cancellation: run.cancel_requested_at
          ? {
              requestedAt: run.cancel_requested_at.toISOString(),
              requestedBy: run.cancel_requested_by,
              delivery: f.cancellation?.state ?? null,
            }
          : null,
        effects: {
          modelCalls: f.calls,
          toolEffects: f.effects.tools,
          publications: f.effects.publications,
          events: f.events.n,
          lastEventAt: f.events.last?.toISOString() ?? null,
        },
        unsettled: f.unsettled,
        abandonment: f.decision ? abandonmentView(f.decision) : null,
      };
    });
  }

  /** Closes the run (owners only; the route admits the role, RLS enforces it again). */
  async abandon(
    ctx: Ctx,
    runId: string,
    body: In<typeof RunAbandonRequest>,
  ): Promise<In<typeof RunAbandonment>> {
    if (body.runId !== runId)
      throw new DomainError(
        'precondition_failed',
        'The confirmation was given for another run; review this run and confirm again.',
      );
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const seen = await trx
        .selectFrom('agent_runs')
        .select('id')
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!seen) throw notFound();
      // The lock every effect authorization and the cancellation take, then the row the worker
      // and the reconciler end the run through: whichever commits first decides.
      await sql`SELECT run_effect_lock(${runId}::uuid)`.execute(trx);
      const run = await trx
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', runId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      if (!isLive(run.state))
        throw new DomainError('conflict', `The run already ended (${run.state}).`);
      if (!run.cancel_requested_at)
        throw new DomainError(
          'run_cancellation_required',
          'Cancel the run first: closing it needs its cancellation committed, so nothing new can start.',
        );
      const f = await RunAbandonService.facts(trx, runId);
      const check = f.check;
      if (
        !check ||
        check.state !== 'unknown' ||
        (check.workflow_status !== 'NOT_FOUND' && check.workflow_status !== 'UNREACHABLE')
      )
        throw new DomainError(
          'run_outcome_not_unknown',
          check
            ? `The run's outcome is not unknown (${check.state}); only a run whose outcome cannot be known is closed this way.`
            : 'The platform has not checked this run’s workflow yet; only a run whose outcome cannot be known is closed this way.',
        );
      if (check.revision !== body.checkRevision)
        throw new DomainError(
          'precondition_failed',
          'The platform checked the run again since you reviewed it; review it and confirm again.',
          { currentRevision: check.revision },
        );
      const status = check.workflow_status;
      const unsettled = f.unsettled;
      const failureReason = [
        `Closed by an owner while its outcome was unknown: ${OBSERVED[status]}. Reason given: ${body.reason}`,
        'Whether work sent before the cancellation finished is not known, and nothing was undone.',
        unsettled.calls > 0
          ? `${unsettled.calls} model call${unsettled.calls === 1 ? ' was' : 's were'} never settled and may have been sent; ${usd(unsettled.micros)} stays held until reconciled.`
          : null,
        'Retry the task to start a new run.',
      ]
        .filter(Boolean)
        .join(' ');
      const ended = await endRunOnce(trx, runId, {
        state: 'failed',
        outcome: 'failed',
        failureReason,
      });
      if (!ended) throw new DomainError('conflict', 'The run already ended.');
      const cancelRequestedAt = run.cancel_requested_at;
      await trx
        .insertInto('run_abandonments')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: run.company_id,
          task_id: run.task_id,
          run_id: runId,
          decided_by: ctx.scope.userId,
          reason: body.reason,
          check_revision: check.revision,
          workflow_status: status,
          last_checked_at: check.last_checked_at,
          cancel_requested_at: cancelRequestedAt,
          unsettled_calls: unsettled.calls,
          unsettled_micros: unsettled.micros,
        })
        .execute();
      // Bound to the confirmed revision: a check written meanwhile refuses the whole closure.
      const closed = await trx
        .updateTable('run_outcome_checks')
        .set({ state: 'abandoned', next_check_at: new Date() })
        .where('run_id', '=', runId)
        .where('state', '=', 'unknown')
        .where('revision', '=', body.checkRevision)
        .executeTakeFirst();
      if (Number(closed.numUpdatedRows) !== 1)
        throw new DomainError(
          'precondition_failed',
          'The platform checked the run again since you reviewed it; review it and confirm again.',
        );
      // Calls authorized and never settled may have been sent: counted in full (ADR-0069).
      await sql`SELECT * FROM auth.model_spend_close_abandoned_run(${runId}::uuid,
            ${'the run was closed by an owner with an unknown outcome; this call may have been sent'})`.execute(
        trx,
      );
      if (run.worker_pool_id)
        await trx
          .updateTable('pool_jobs')
          .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
          .where('run_id', '=', runId)
          .where('status', 'in', ['queued', 'leased'])
          .execute();
      const last = await trx
        .selectFrom('run_events')
        .select(sql<number>`coalesce(max(seq), 0)`.as('seq'))
        .where('run_id', '=', runId)
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('run_events')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: ended.company_id,
          run_id: runId,
          // Past every sequence window an effect authorized before the fence may still write
          // (a model step reserves MODEL_STEP_SEQS), so its late evidence is never swallowed.
          seq: Number(last.seq) + MODEL_STEP_SEQS,
          type: 'RUN_FAILED',
          payload: JSON.stringify({
            outcome: 'failed',
            reason: failureReason.slice(0, 500),
            abandoned: true,
            decidedBy: ctx.scope.userId,
            workflowStatus: status,
            usage: ended.usage,
            unsettledCalls: unsettled.calls,
            unsettledMicros: unsettled.micros,
          }),
        })
        .execute();
      const taskMoved = await moveTaskIfCurrentRun(trx, ended, runId, 'failed');
      if (taskMoved)
        await trx
          .insertInto('task_transitions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: ended.company_id,
            task_id: ended.task_id,
            from_state: 'running',
            to_state: 'failed',
            actor_type: 'human',
            actor_id: ctx.scope.userId,
            reason: `run closed with an unknown outcome: ${body.reason}`.slice(0, 2000),
            run_id: runId,
            correlation_id: ctx.correlationId,
          })
          .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'agent_run.abandoned',
        resourceType: 'agent_run',
        resourceId: runId,
        metadata: {
          outcome: 'failed',
          remoteOutcome: 'unknown',
          workflowStatus: status,
          checkRevision: check.revision,
          taskId: ended.task_id,
          taskMoved,
          unsettledCalls: unsettled.calls,
          unsettledMicros: unsettled.micros,
        },
        event: {
          type: 'AgentRunFinished',
          version: 1,
          payload: { runId, taskId: ended.task_id, outcome: 'failed', abandoned: true },
        },
      });
      const decision = await trx
        .selectFrom('run_abandonments')
        .selectAll()
        .where('run_id', '=', runId)
        .executeTakeFirstOrThrow();
      return abandonmentView(decision);
    });
  }
}
