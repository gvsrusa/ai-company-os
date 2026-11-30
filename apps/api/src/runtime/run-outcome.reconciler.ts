import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import {
  endRunOnce,
  LIVE_RUN_STATES,
  PERSISTENT_UNKNOWN_STREAK,
  RUN_OUTCOME_UNKNOWN_PERSISTED,
  withServiceTx,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import type { z } from 'zod';
import type { RunAbandonment, RunOutcomeCheck } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { DB, LOGGER, TEMPORAL } from '../tokens.js';
import { recordChange } from '../audit/record.js';

export interface OutcomeReconcilePass {
  claimed: number;
  /** The workflow ended without an outcome: the run was failed (or cancelled) with the reason. */
  recovered: number;
  /** The workflow is still running: left alone, looked at again later. */
  running: number;
  /** Temporal unreachable or without history: the outcome stays unknown and visible. */
  unknown: number;
  /** The run recorded its own outcome meanwhile, or the lease was taken over. */
  skipped: number;
}

export type OutcomeVerdict = 'recovered' | 'running' | 'unknown' | 'skipped';

type Observation =
  | { kind: 'running'; status: string }
  | { kind: 'ended'; status: string; closedAt: Date | null }
  | { kind: 'unknown'; status: 'NOT_FOUND' | 'UNREACHABLE'; detail: string };

const BATCH = 20;
/** A claim lapses after this, so a crashed reconciler's runs are claimed again. */
const LEASE_SECONDS = 120;
/** The first look happens this long after the hand-off was confirmed. */
export const FIRST_CHECK_AFTER_SECONDS = 300;
/** A running workflow is looked at again after this. */
const RECHECK_RUNNING_SECONDS = 300;
/** Temporal states in which the workflow can no longer record anything. */
const ENDED = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT']);

const ENDED_TEXT: Record<string, string> = {
  TERMINATED: 'was terminated by the execution service',
  TIMED_OUT: 'reached its execution time limit',
  FAILED: 'failed in the execution service',
  CANCELLED: 'was cancelled in the execution service',
  COMPLETED: 'completed',
};

const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(6).replace(/0{1,4}$/, '')}`;

type Trx = Transaction<Schema>;

/**
 * Moves a run's task out of running, only while this run is still the task's latest and the task
 * still runs it (ADR-0093). Shared by outcome recovery and an owner's closure (ADR-0097). Returns
 * whether the task moved.
 */
export async function moveTaskIfCurrentRun(
  trx: Trx,
  ended: { task_id: string },
  runId: string,
  nextTask: 'failed' | 'ready',
): Promise<boolean> {
  const moved = await trx
    .updateTable('tasks')
    .set({ state: nextTask })
    .where('id', '=', ended.task_id)
    .where('state', '=', 'running')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('agent_runs as n')
            .select('n.id')
            .where('n.task_id', '=', ended.task_id)
            .where(
              sql<boolean>`(n.created_at, n.id) > (SELECT r.created_at, r.id FROM agent_runs r WHERE r.id = ${runId}::uuid)`,
            ),
        ),
      ),
    )
    .executeTakeFirst();
  return Number(moved.numUpdatedRows) > 0;
}

/** What a written observation reads back as: its state and unknown period (ADR-0134). */
const NOTED = ['state', 'unknown_episode', 'unknown_streak'] as const;
/** Final check states: nothing the reconciler observes later changes them. */
const FINAL_CHECK_STATES = ['recovered', 'abandoned'] as const;
type In<T extends z.ZodType> = z.infer<T>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** The stored decision as the API shows it (ADR-0097). */
export function abandonmentView(a: {
  run_id: string;
  decided_by: string;
  decided_at: Date;
  reason: string;
  check_revision: number;
  workflow_status: 'NOT_FOUND' | 'UNREACHABLE';
  last_checked_at: Date | null;
  cancel_requested_at: Date;
  unsettled_calls: number;
  unsettled_micros: string | number;
}): In<typeof RunAbandonment> {
  return {
    runId: a.run_id,
    decidedBy: a.decided_by,
    decidedAt: a.decided_at.toISOString(),
    reason: a.reason,
    checkRevision: a.check_revision,
    workflowStatus: a.workflow_status,
    lastCheckedAt: a.last_checked_at?.toISOString() ?? null,
    cancelRequestedAt: a.cancel_requested_at.toISOString(),
    unsettledCalls: a.unsettled_calls,
    unsettledMicros: Number(a.unsettled_micros),
  };
}

/**
 * Runs whose dispatched workflow ended without recording an outcome (ADR-0093). The worker
 * normally writes the terminal run event and moves the task; if Temporal ends the workflow first
 * (execution timeout, termination), the hand-off is settled (ADR-0065) while the run and its task
 * stay live. This loop leases live runs whose dispatch started a while ago
 * (auth.claim_overdue_run_outcomes, safe in every API process), describes the workflow and, as
 * the tenant's service principal:
 *
 * - running: leaves the run alone and looks again later;
 * - ended (terminated, timed out, failed, cancelled, completed): fails the run with the observed
 *   reason through the conditional terminal write shared with the worker (`endRunOnce`), keeping
 *   its events, artifacts and known usage, turning every still-held model-spend hold into an
 *   ambiguous one (counted in full), and moving the task to failed (ready for a cancellation that
 *   was asked for) only while this run is still the task's latest and the task is running;
 * - unreachable, or no history (expired or never there): records the outcome as unknown, visible
 *   on the run, and looks again later.
 *
 * It never starts, retries or replaces a workflow; retrying is the ordinary task retry.
 */
@Injectable()
export class RunOutcomeReconciler {
  /** Upper bound on one describe call, so an unreachable service cannot stall a pass. */
  describeTimeoutMs = 10_000;

  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TEMPORAL) private readonly temporal: Pick<Client, 'workflow'>,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async observe(workflowId: string): Promise<Observation> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const d = await Promise.race([
        this.temporal.workflow.getHandle(workflowId).describe(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no answer within ${this.describeTimeoutMs} ms`)),
            this.describeTimeoutMs,
          );
        }),
      ]);
      const status = d.status.name;
      if (ENDED.has(status)) return { kind: 'ended', status, closedAt: d.closeTime ?? null };
      return { kind: 'running', status };
    } catch (e) {
      if (e instanceof WorkflowNotFoundError)
        return {
          kind: 'unknown',
          status: 'NOT_FOUND',
          detail:
            'The execution service has no history of this workflow (its retention may have expired), so whether the run finished is unknown.',
        };
      this.log.warn({ err: e, workflowId }, 'run outcome check inconclusive');
      return {
        kind: 'unknown',
        status: 'UNREACHABLE',
        detail: `The execution service could not be asked: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Writes the observation; with a claim token only while that lease is still ours. */
  private async note(
    trx: Trx,
    run: { tenant_id: string; company_id: string; task_id: string; id: string },
    claim: string | null,
    v: {
      state: 'watching' | 'unknown' | 'recovered' | 'closed';
      status: string | null;
      detail: string | null;
      nextInSeconds: number;
    },
  ) {
    const now = new Date();
    const set = {
      state: v.state,
      workflow_status: v.status,
      detail: v.detail?.slice(0, 2000) ?? null,
      last_checked_at: now,
      next_check_at: sql<Date>`now() + make_interval(secs => ${v.nextInSeconds})`,
      recovered_at: v.state === 'recovered' ? now : null,
    };
    if (claim)
      return trx
        .updateTable('run_outcome_checks')
        .set({
          ...set,
          checks: sql<number>`checks + 1`,
          first_checked_at: sql<Date>`coalesce(first_checked_at, now())`,
        })
        .where('run_id', '=', run.id)
        .where('claim_token', '=', claim)
        .where('state', 'not in', [...FINAL_CHECK_STATES])
        .returning(NOTED)
        .executeTakeFirst();
    // Unleased callers (two at once for one run) take turns: a first insert races otherwise.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`run-outcome:${run.id}`}, 0))`.execute(
      trx,
    );
    return trx
      .insertInto('run_outcome_checks')
      .values({
        tenant_id: run.tenant_id,
        company_id: run.company_id,
        task_id: run.task_id,
        run_id: run.id,
        ...set,
        checks: 1,
        first_checked_at: now,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'run_id'])
          .doUpdateSet({
            ...set,
            checks: sql<number>`run_outcome_checks.checks + 1`,
            first_checked_at: sql<Date>`coalesce(run_outcome_checks.first_checked_at, now())`,
          })
          .where('run_outcome_checks.state', 'not in', [...FINAL_CHECK_STATES]),
      )
      .returning(NOTED)
      .executeTakeFirst();
  }

  private static backoff(checks: number, status: string) {
    // History does not come back; an unreachable service usually does.
    if (status === 'NOT_FOUND') return 3600;
    return Math.min(60 * 2 ** Math.max(checks, 0), 1800);
  }

  /**
   * Looks at one run and records what was seen. Safe to call concurrently with itself and with
   * the worker's own finalization: only one terminal write can succeed.
   */
  async reconcileRun(tenantId: string, runId: string, claim: string | null = null) {
    const found = await withServiceTx(this.db, tenantId, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'tenant_id', 'company_id', 'task_id', 'state', 'workflow_id'])
        .where('id', '=', runId)
        .executeTakeFirst();
      const check = await trx
        .selectFrom('run_outcome_checks')
        .select(['checks', 'claim_token', 'state'])
        .where('run_id', '=', runId)
        .executeTakeFirst();
      return run ? { run, check } : null;
    });
    if (!found) return 'skipped' as const;
    const { run, check } = found;
    if (claim && check?.claim_token !== claim) return 'skipped' as const;
    if (!(LIVE_RUN_STATES as readonly string[]).includes(run.state)) {
      if (
        check &&
        check.state !== 'recovered' &&
        check.state !== 'closed' &&
        check.state !== 'abandoned'
      )
        await withServiceTx(this.db, tenantId, (trx) =>
          this.note(trx, run, claim, {
            state: 'closed',
            status: null,
            detail: null,
            nextInSeconds: 0,
          }),
        );
      return 'skipped' as const;
    }
    const seen = await this.observe(run.workflow_id);
    if (seen.kind === 'running') {
      await withServiceTx(this.db, tenantId, (trx) =>
        this.note(trx, run, claim, {
          state: 'watching',
          status: seen.status,
          detail: null,
          nextInSeconds: RECHECK_RUNNING_SECONDS,
        }),
      );
      return 'running' as const;
    }
    if (seen.kind === 'unknown') {
      await withServiceTx(this.db, tenantId, async (trx, scope) => {
        const noted = await this.note(trx, run, claim, {
          state: 'unknown',
          status: seen.status,
          detail: seen.detail,
          nextInSeconds: RunOutcomeReconciler.backoff(check?.checks ?? 0, seen.status),
        });
        // ADR-0134: the second consecutive unknown observation of one unknown period makes it
        // eligible for owners' push, committed with that observation. Once per period: later
        // observations of the same period, and a lost lease, emit nothing.
        if (
          noted?.state === 'unknown' &&
          noted.unknown_episode &&
          noted.unknown_streak === PERSISTENT_UNKNOWN_STREAK
        )
          await recordChange(trx, {
            tenantId,
            actorId: scope.userId,
            actorType: 'service',
            correlationId: randomUUID(),
            action: 'agent_run.outcome_unknown_persisted',
            resourceType: 'agent_run',
            resourceId: run.id,
            metadata: { workflowStatus: seen.status, observations: noted.unknown_streak },
            event: {
              type: RUN_OUTCOME_UNKNOWN_PERSISTED,
              version: 1,
              payload: {
                runId: run.id,
                taskId: run.task_id,
                episode: noted.unknown_episode,
              },
            },
          });
      });
      return 'unknown' as const;
    }
    return this.recover(tenantId, run, claim, seen);
  }

  private async recover(
    tenantId: string,
    run: { id: string; tenant_id: string; company_id: string; task_id: string },
    claim: string | null,
    seen: { status: string; closedAt: Date | null },
  ): Promise<OutcomeVerdict> {
    return withServiceTx(this.db, tenantId, async (trx, scope) => {
      const live = await trx
        .selectFrom('agent_runs')
        .select(['cancel_requested_at', 'worker_pool_id'])
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow();
      const cancelled = seen.status === 'CANCELLED' && live.cancel_requested_at !== null;
      const at = seen.closedAt ? ` at ${seen.closedAt.toISOString()}` : '';
      const base = cancelled
        ? `The run was cancelled: its workflow was cancelled${at} before it recorded the cancellation.`
        : `The run's workflow ${ENDED_TEXT[seen.status] ?? seen.status.toLowerCase()}${at} before the run recorded an outcome. Its events, artifacts and known usage are kept; retry the task to start a new run.`;
      const ended = await endRunOnce(trx, run.id, {
        state: cancelled ? 'cancelled' : 'failed',
        outcome: cancelled ? 'cancelled' : 'failed',
        failureReason: cancelled ? null : base,
      });
      if (!ended) {
        // The worker (or another reconciler) recorded the outcome first; it stands.
        await this.note(trx, run, claim, {
          state: 'closed',
          status: seen.status,
          detail: null,
          nextInSeconds: 0,
        });
        return 'skipped';
      }
      // Calls authorized and never settled may have been sent: counted in full (ADR-0069).
      await sql`SELECT * FROM auth.model_spend_close_abandoned_run(${run.id}::uuid,
            ${'the run ended without its worker; this call may have been sent'})`.execute(trx);
      // What stays counted in full: unresolved holds with a positive amount (a free call is not).
      const open = await trx
        .selectFrom('model_spend_reservations')
        .select([
          sql<string>`count(*)`.as('n'),
          sql<string>`coalesce(sum(reserved_micros), 0)`.as('micros'),
        ])
        .where('agent_run_id', '=', run.id)
        .where('state', '=', 'ambiguous')
        .where(sql<boolean>`reserved_micros > 0`)
        .executeTakeFirstOrThrow();
      const holds = { unsettled: Number(open.n) };
      const unsettledMicros = Number(open.micros);
      const reason =
        holds.unsettled > 0
          ? `${base} ${holds.unsettled} model call${holds.unsettled === 1 ? ' was' : 's were'} never settled and may have been sent; ${usd(unsettledMicros)} stays held until reconciled.`
          : base;
      if (!cancelled && reason !== base)
        await trx
          .updateTable('agent_runs')
          .set({ failure_reason: reason.slice(0, 2000) })
          .where('id', '=', run.id)
          .execute();
      // A pool run's open job is cancelled with it: no pool leases it any more (ADR-0046).
      if (live.worker_pool_id)
        await trx
          .updateTable('pool_jobs')
          .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
          .where('run_id', '=', run.id)
          .where('status', 'in', ['queued', 'leased'])
          .execute();
      const last = await trx
        .selectFrom('run_events')
        .select(sql<number>`coalesce(max(seq), 0)`.as('seq'))
        .where('run_id', '=', run.id)
        .executeTakeFirstOrThrow();
      const outcome = cancelled ? 'cancelled' : 'failed';
      await trx
        .insertInto('run_events')
        .values({
          tenant_id: tenantId,
          company_id: ended.company_id,
          run_id: run.id,
          seq: Number(last.seq) + 1,
          type: cancelled ? 'RUN_CANCELLED' : 'RUN_FAILED',
          payload: JSON.stringify({
            outcome,
            reason: reason.slice(0, 500),
            recovered: true,
            workflowStatus: seen.status,
            usage: ended.usage,
            unsettledCalls: holds.unsettled,
            unsettledMicros,
          }),
        })
        .execute();
      // Only while this run is still the task's latest and the task still runs it.
      const nextTask = cancelled ? 'ready' : 'failed';
      const taskMoved = await moveTaskIfCurrentRun(trx, ended, run.id, nextTask);
      const correlationId = randomUUID();
      if (taskMoved)
        await trx
          .insertInto('task_transitions')
          .values({
            tenant_id: tenantId,
            company_id: ended.company_id,
            task_id: ended.task_id,
            from_state: 'running',
            to_state: nextTask,
            actor_type: 'service',
            actor_id: scope.userId,
            reason: `run ${outcome}: ${reason}`.slice(0, 2000),
            run_id: run.id,
            correlation_id: correlationId,
          })
          .execute();
      await this.note(trx, run, claim, {
        state: 'recovered',
        status: seen.status,
        detail: null,
        nextInSeconds: 0,
      });
      await recordChange(trx, {
        tenantId,
        actorId: scope.userId,
        actorType: 'service',
        correlationId,
        action: 'agent_run.outcome_recovered',
        resourceType: 'agent_run',
        resourceId: run.id,
        metadata: {
          outcome,
          workflowStatus: seen.status,
          taskId: ended.task_id,
          taskMoved,
          unsettledCalls: holds.unsettled,
        },
        event: {
          type: 'AgentRunFinished',
          version: 1,
          payload: { runId: run.id, taskId: ended.task_id, outcome, recovered: true },
        },
      });
      return 'recovered';
    });
  }

  /** One pass: claim overdue live runs and look at each one. */
  async runOnce(opts: { firstCheckAfterSeconds?: number } = {}): Promise<OutcomeReconcilePass> {
    const pass: OutcomeReconcilePass = {
      claimed: 0,
      recovered: 0,
      running: 0,
      unknown: 0,
      skipped: 0,
    };
    const first = opts.firstCheckAfterSeconds ?? FIRST_CHECK_AFTER_SECONDS;
    const claims = await sql<{ tenant_id: string; run_id: string; claim_token: string }>`
      SELECT tenant_id, run_id, claim_token
        FROM auth.claim_overdue_run_outcomes(${BATCH}::integer, ${LEASE_SECONDS}::integer, ${first}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      try {
        pass[await this.reconcileRun(c.tenant_id, c.run_id, c.claim_token)] += 1;
      } catch (e) {
        // The lease lapses and the run is claimed again by a later pass.
        pass.unknown += 1;
        this.log.error(
          { err: e, runId: c.run_id, tenantId: c.tenant_id },
          'run outcome not reconciled',
        );
      }
    }
    return pass;
  }

  /** The last observation of a run, for its page (404 before the first check or when hidden). */
  async check(scope: TenantScope, runId: string): Promise<In<typeof RunOutcomeCheck>> {
    const c = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('run_outcome_checks as c')
        .innerJoin('agent_runs as r', 'r.id', 'c.run_id')
        .select([
          'c.run_id',
          'c.state',
          'c.workflow_status',
          'c.detail',
          'c.checks',
          'c.first_checked_at',
          'c.last_checked_at',
          'c.next_check_at',
          'c.recovered_at',
          'c.revision',
          'r.state as run_state',
        ])
        .where('c.run_id', '=', runId)
        .executeTakeFirst()
        .then(async (row) =>
          row
            ? {
                ...row,
                abandonment:
                  (await trx
                    .selectFrom('run_abandonments')
                    .selectAll()
                    .where('run_id', '=', runId)
                    .executeTakeFirst()) ?? null,
              }
            : null,
        ),
    );
    if (!c) throw notFound();
    const live = (LIVE_RUN_STATES as readonly string[]).includes(c.run_state);
    return {
      runId: c.run_id,
      // A run that ended by itself after the last look reads as closed.
      state: !live && (c.state === 'watching' || c.state === 'unknown') ? 'closed' : c.state,
      workflowStatus: c.workflow_status,
      detail: c.detail,
      checks: c.checks,
      firstCheckedAt: c.first_checked_at?.toISOString() ?? null,
      lastCheckedAt: c.last_checked_at?.toISOString() ?? null,
      nextCheckAt: live ? c.next_check_at.toISOString() : null,
      recoveredAt: c.recovered_at?.toISOString() ?? null,
      revision: c.revision,
      abandonment: c.abandonment ? abandonmentView(c.abandonment) : null,
    };
  }

  start(intervalMs: number): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await this.runOnce();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'run outcome reconciler pass');
        } catch (e) {
          this.log.error({ err: e }, 'run outcome reconciler pass failed');
        }
        if (!full && !stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, intervalMs);
          });
      }
    })();
    return {
      async stop() {
        stopped = true;
        wake?.();
        await loop;
      },
    };
  }
}
