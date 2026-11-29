import { Context } from '@temporalio/activity';
import { sql, type Selectable, type Transaction } from 'kysely';
import {
  callCostMicros,
  isPriced,
  parseOpenAICompatibleRoute,
  type ChatMessage,
  type ModelPricing,
  type ModelResponse,
  type WorkEnvelope,
} from '@aicos/agent-runtime';
import { withRunTx, type DB, type PlanDraftsTable } from '@aicos/database';
import {
  POOL_JOB_MAX_BYTES,
  POOL_JOB_PICKUP_SECONDS,
  poolJobRelease,
  poolOnline,
} from '@aicos/domain';
import { vaultSecretName } from '@aicos/integrations';
import type { Deps } from './activities.js';
import { firstIssue, PoolModelOutcome, type PoolModelInput } from './pool-contract.js';
import type { PoolPlanInput } from './pool-planning.js';
import { keepAmbiguous, refusalFailure, releaseCall, reserveCall, settleCall } from './spend.js';

/**
 * ADR-0143: the planning call of a draft whose planner runs on a private worker pool, on the
 * platform side. The planning run (bound by its signed envelope to the draft's planning run id)
 * re-checks the pinned pool, gives the pool only the route's endpoint coordinates (a credential
 * by `env:` reference, resolved by the pool itself; secret-store credentials never leave the
 * platform and refuse the call), authorizes the call on the spend ledger as a pool call, and
 * creates one `plan_step` job under the draft's generation lock. It then follows that job:
 *
 * - never leased (no compatible worker online in time, deadline, refused before a lease): the
 *   hold is released and nothing was sent;
 * - leased and then lost (lease ran out, the pool failed the job, the time limit ended while it
 *   worked): the call may have reached the provider, so the hold stays ambiguous, the usage is
 *   unknown and the call is never sent again;
 * - the draft stopped generating (cancelled, reconciled): the job is cancelled with it (database
 *   trigger), so a late answer is refused; nothing of it becomes tasks;
 * - answered: the pool's result is re-validated with the pool contract and settled from its
 *   usage before the planner's answer is checked and parsed like a platform answer.
 */
type Draft = Selectable<PlanDraftsTable>;
type Trx = Transaction<DB>;
type PoolEndpoint = PoolModelInput['endpoint'];

export type PoolPlanningResult =
  /** A re-validated answer, settled on the ledger. */
  | { kind: 'answer'; res: ModelResponse; costMicros: number }
  /** The pool reported the provider call failed; it may have been billed (hold ambiguous). */
  | { kind: 'provider'; transient: boolean; message: string }
  /** Refused before anything was sent (pool, credential); no hold was taken. */
  | { kind: 'refused'; message: string; credential?: boolean }
  /** No worker leased the call; its hold was released and nothing was sent. */
  | { kind: 'unsent'; message: string }
  /** A worker took the call and no answer came back: usage unknown, never sent again. */
  | { kind: 'lost'; message: string }
  /** The draft stopped generating; `sent` when a worker had already taken the call. */
  | { kind: 'stopped'; sent: boolean };

const FREE: ModelPricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 };

/** The route's endpoint as the pool receives it: coordinates and an `env:` reference only. */
async function endpointFor(
  trx: Trx,
  d: Draft,
  route: string,
): Promise<
  | { ok: true; endpoint: PoolEndpoint; pricing: ModelPricing; version: number | null }
  | { ok: false; message: string; credential: boolean }
> {
  const compatible = parseOpenAICompatibleRoute(route);
  if (!compatible) return { ok: true, endpoint: null, pricing: FREE, version: null };
  const e = await trx
    .selectFrom('model_endpoints')
    .selectAll()
    .where('company_id', '=', d.company_id)
    .where('alias', '=', compatible.alias)
    .executeTakeFirst();
  if (!e)
    return {
      ok: false,
      credential: false,
      message: `model route ${route} is unavailable: no model endpoint "${compatible.alias}" is configured for this company`,
    };
  if (e.credential_ref !== null && vaultSecretName(e.credential_ref) !== null)
    return {
      ok: false,
      credential: true,
      message: `The model endpoint "${e.alias}" uses the credential ${e.credential_ref}, which is in the company secret store. A private worker pool resolves credentials from its own environment and is never sent secret store material, so the planner on the pool cannot use it. Point the endpoint at an env: reference that the pool's host sets, then generate the plan again.`,
    };
  const pricing = {
    promptPer1kMicros: e.price_per_1k_prompt_micros,
    completionPer1kMicros: e.price_per_1k_completion_micros,
  };
  return {
    ok: true,
    endpoint: { alias: e.alias, baseUrl: e.base_url, credentialRef: e.credential_ref, pricing },
    pricing,
    version: e.version,
  };
}

/** The pinned pool, re-checked: active, of the draft's company, recently seen. */
async function poolProblem(trx: Trx, deps: Deps, d: Draft): Promise<string | null> {
  if (deps.poolsEnabled === false)
    return 'Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true), so the planner on its pool cannot run; no model was called.';
  const pool = await trx
    .selectFrom('worker_pools')
    .select(['status', 'company_id', 'last_seen_at'])
    .where('id', '=', d.worker_pool_id ?? '')
    .executeTakeFirst();
  if (!pool || pool.status !== 'active' || pool.company_id !== d.company_id)
    return `The private worker pool ${d.planner_name} plans on was revoked, so no planning call was sent. Assign another pool or the platform worker, then draft the plan again.`;
  if (!poolOnline(pool.last_seen_at, new Date()))
    return `pool_offline: no private worker of the pool has been seen recently, so no planning call was sent. Start a worker of the pool (${poolJobRelease(['plan_call'])} or later), then generate the plan again.`;
  return null;
}

const generationStopped = (e: unknown) =>
  typeof e === 'object' &&
  e !== null &&
  (e as { code?: unknown }).code === '55000' &&
  /plan_generation_stopped/.test(String((e as { message?: unknown }).message));

export async function poolPlanningCall(
  deps: Deps,
  env: WorkEnvelope,
  d: Draft,
  call: {
    /** 1-based position of the route among the draft's routes (the ledger key). */
    index: number;
    route: string;
    messages: ChatMessage[];
    maxOutputTokens: number;
    deadline: number;
  },
): Promise<PoolPlanningResult> {
  const { db } = deps;
  const poolId = d.worker_pool_id;
  if (!poolId) return { kind: 'refused', message: 'the plan draft names no private worker pool' };
  const checked = await withRunTx(db, env, async (trx) => {
    const problem = await poolProblem(trx, deps, d);
    if (problem) return { ok: false as const, message: problem, credential: false };
    return endpointFor(trx, d, call.route);
  });
  if (!checked.ok)
    return { kind: 'refused', message: checked.message, credential: checked.credential };
  const [system, user] = call.messages;
  if (call.messages.length !== 2 || system?.role !== 'system' || user?.role !== 'user')
    return { kind: 'refused', message: 'the planning messages are not a system and a user one' };
  const timeoutMs = Math.min(3_600_000, Math.max(1000, call.deadline - Date.now()));
  const input: PoolPlanInput = {
    tenantId: env.tenantId,
    planningRunId: env.runId,
    draftId: d.id,
    route: call.route,
    endpoint: checked.endpoint,
    messages: [
      { role: 'system', content: system.content },
      { role: 'user', content: user.content },
    ],
    maxOutputTokens: call.maxOutputTokens,
    timeoutMs,
  };
  const body = JSON.stringify(input);
  if (Buffer.byteLength(body) > POOL_JOB_MAX_BYTES)
    return {
      kind: 'refused',
      message: `the planning call is larger than the ${POOL_JOB_MAX_BYTES}-byte pool job limit; shorten the objective or the selected requirements`,
    };

  // ADR-0069: authorized first, as a pool call (a paid route is refused under a cost budget).
  const key = `plan:1:${call.index}`;
  const auth = await reserveCall(db, env, {
    key,
    step: 'plan',
    attempt: 1,
    route: call.route,
    endpointVersion: checked.version,
    pricing: checked.pricing,
    adapter: null,
    request: null,
    pool: true,
  });
  // `existing`: this attempt was already authorized and may have been sent; never again.
  if (auth.result.outcome !== 'reserved') throw refusalFailure(auth.result, call.route);

  let jobId: string;
  try {
    jobId = await withRunTx(db, env, async (trx) => {
      const row = await trx
        .insertInto('pool_jobs')
        .values({
          tenant_id: env.tenantId,
          company_id: d.company_id,
          pool_id: poolId,
          plan_draft_id: d.id,
          seq: call.index - 1,
          kind: 'plan_step',
          input: body,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
  } catch (e) {
    await releaseCall(db, env, key, 'the planning call was not handed to the pool');
    if (generationStopped(e)) return { kind: 'stopped', sent: false };
    throw e;
  }

  const activity = Context.current();
  const pickupSeconds = deps.poolPickupSeconds ?? POOL_JOB_PICKUP_SECONDS;
  let queuedSince = Date.now();
  let open = true;
  const ambiguous = (note: string) =>
    keepAmbiguous(db, env, key, note).catch((err: unknown) =>
      deps.log.warn({ err, planningRunId: env.runId }, 'planning pool hold not kept'),
    );
  const release = (note: string) =>
    releaseCall(db, env, key, note).catch((err: unknown) =>
      deps.log.warn({ err, planningRunId: env.runId }, 'planning pool hold not released'),
    );
  const cancelJob = (trx: Trx) =>
    trx
      .updateTable('pool_jobs')
      .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
      .where('id', '=', jobId)
      .where('status', 'in', ['queued', 'leased'])
      .execute();
  try {
    for (;;) {
      activity.heartbeat();
      const late = Date.now() > call.deadline;
      const job = await withRunTx(db, env, async (trx) => {
        // A planning call is leased once: a lease that ran out is never offered again.
        await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                    finished_at = now(), error_type = 'PoolJobLeaseLost',
                    error_message = 'the private worker that took the planning call stopped renewing its lease; the call may have been made'
                  WHERE id = ${jobId} AND status = 'leased' AND lease_expires_at <= now()`.execute(
          trx,
        );
        await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                    finished_at = now(), error_type = 'PlanningDeadlinePassed',
                    error_message = 'the planning run''s time limit ended before a private worker took the call'
                  WHERE id = ${jobId} AND status = 'queued' AND deadline_at <= clock_timestamp()`.execute(
          trx,
        );
        if (late) await cancelJob(trx);
        const row = await trx
          .selectFrom('pool_jobs')
          .select(['status', 'result', 'error_type', 'error_message', 'attempts'])
          .select(['passed_over_version'])
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        const draft = await trx
          .selectFrom('plan_drafts')
          .select('status')
          .where('id', '=', d.id)
          .executeTakeFirstOrThrow();
        return { ...row, draft: draft.status };
      });
      const sent = job.attempts > 0;
      if (job.status === 'completed') {
        open = false;
        return await answered(job.result);
      }
      if (job.draft !== 'generating') {
        // Cancelled with the draft (trigger): a late answer is refused by the lease protocol.
        open = false;
        if (sent) await ambiguous('the plan draft stopped generating while the pool worked');
        else await release('the plan draft stopped generating before a worker took the call');
        return { kind: 'stopped', sent };
      }
      if (job.status !== 'queued' && job.status !== 'leased') {
        open = false;
        if (!sent) {
          await release('no private worker took the planning call');
          return {
            kind: 'unsent',
            message:
              job.error_type === 'PlanningDeadlinePassed' || late
                ? `The planning run's time limit ended before a private worker of the pool took the planning call, so no model was called. Generate again when a worker of the pool (${poolJobRelease(['plan_call'])} or later) is running.`
                : `The planning call ended before a private worker took it (${job.status}); no model was called. Generate again.`,
          };
        }
        await ambiguous(`the private worker pool did not answer the planning call (${job.status})`);
        return {
          kind: 'lost',
          message:
            job.error_type === 'PoolJobLeaseLost'
              ? 'The private worker that took the planning call stopped answering (its lease ran out). The call may have reached the model, so the usage is unknown, and it was not sent again; no task was proposed. Generate again.'
              : job.status === 'failed'
                ? `The private worker reported that the planning call failed: ${(job.error_message ?? 'no reason given').slice(0, 500)}. The usage is unknown; no task was proposed.`
                : late
                  ? "The planning run's time limit ended while the private worker worked on the planning call. The usage is unknown and the call was not sent again; no task was proposed. Generate again, or raise the time limit of the execution policy."
                  : `The planning call on the private worker pool ended without an answer (${job.status}). The usage is unknown and it was not sent again; no task was proposed.`,
        };
      }
      if (job.status === 'leased') queuedSince = Date.now();
      else if (Date.now() - queuedSince > pickupSeconds * 1000) {
        await withRunTx(db, env, cancelJob);
        open = false;
        await release('no private worker took the planning call in time');
        const release_ = poolJobRelease(['plan_call']);
        return {
          kind: 'unsent',
          message: job.passed_over_version
            ? `pool_worker_outdated: no private worker of the pool at ${release_} or later took the planning call within ${pickupSeconds} seconds; a worker on ${job.passed_over_version} passed it over because it cannot make a tool-free planning call, so no model was called. Upgrade the pool's workers to ${release_} or later, then generate again.`
            : `pool_offline: no private worker of the pool took the planning call within ${pickupSeconds} seconds, so no model was called. Start a worker of the pool (${release_} or later), then generate again.`,
        };
      }
      await activity.sleep(500);
    }
  } finally {
    if (open)
      await withRunTx(db, env, cancelJob).catch((e: unknown) =>
        deps.log.warn({ err: e, planningRunId: env.runId }, 'open planning pool job not cancelled'),
      );
  }

  /** The pool's answer, re-validated and settled; anything invalid is never persisted. */
  async function answered(raw: unknown): Promise<PoolPlanningResult> {
    const parsed = PoolModelOutcome.safeParse(raw);
    if (!parsed.success) {
      await ambiguous('the private worker returned an invalid planning result');
      return {
        kind: 'lost',
        message: `The private worker returned an invalid planning result (${firstIssue(parsed.error)}); nothing of it was kept. The usage is unknown; no task was proposed.`,
      };
    }
    const out = parsed.data;
    if (!out.ok) {
      await ambiguous(`the pool reported the planning call failed: ${out.error}`);
      return { kind: 'provider', transient: out.transient, message: out.error };
    }
    const r = out.response;
    if (isPriced(checked.ok ? checked.pricing : FREE) && r.usageReported === false) {
      await ambiguous('the provider reported no usage for a priced call');
      return {
        kind: 'provider',
        transient: false,
        message: 'model endpoint reported no token usage, so a priced route cannot be metered',
      };
    }
    const res: ModelResponse = {
      content: r.content,
      toolCalls: r.toolCalls,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      durationMs: r.durationMs,
      ...(r.usageReported === undefined ? {} : { usageReported: r.usageReported }),
      ...(r.finishReason ? { finishReason: r.finishReason } : {}),
    };
    let costMicros = callCostMicros(res, checked.ok ? checked.pricing : FREE);
    try {
      const s = await settleCall(db, env, key, res);
      if (s.outcome === 'settled' || s.outcome === 'already_settled') costMicros = s.settledMicros;
    } catch (e) {
      deps.log.warn({ err: e, planningRunId: env.runId }, 'planning pool settlement not recorded');
    }
    return { kind: 'answer', res, costMicros };
  }
}
