import { createHash } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import {
  callCostMicros,
  callBound,
  isPriced,
  ModelError,
  PROVIDER_RESPONSE_ID,
  type ModelResponse,
  type ModelAdapter,
  type ModelPricing,
  type ModelRequest,
  type WorkEnvelope,
} from '@aicos/agent-runtime';
import { withRunTx, type DB } from '@aicos/database';
import { usdFromMicros } from '@aicos/domain';
import { fenced, FENCE_FAILURES } from './run-fence.js';
import { rotatingChat, type KeyRotation } from './key-rotation.js';

/**
 * Model-spend ledger calls of the run-bound worker (ADR-0069). Every provider call is authorized
 * by `auth.model_spend_reserve` in its own committed transaction before any network I/O (against
 * the project's monthly limit when one binds, and the run's cost budget always, ADR-0088), and
 * settled, released or kept ambiguous afterwards. The definer functions derive the tenant,
 * project and budgets from the current run only; the worker cannot write the ledger otherwise.
 */
export type ReserveOutcome =
  | 'reserved'
  | 'existing'
  | 'limit_exceeded'
  | 'run_budget_exceeded'
  | 'unbounded'
  | 'pool_paid_capped'
  | 'tariff_disabled'
  | 'no_run';

export interface ReserveResult {
  outcome: ReserveOutcome;
  key?: string | undefined;
  state?: string | undefined;
  month?: string | undefined;
  reservedMicros?: number | undefined;
  limitMicros?: number | null | undefined;
  settledMicros?: number | undefined;
  heldMicros?: number | undefined;
  runUsedMicros?: number | undefined;
  runMaxMicros?: number | undefined;
  /** What binds a refused call (ADR-0088): the run's cost ceiling or the project's limit. */
  binding?: 'run' | 'project' | undefined;
}

/** Failure types the workflow maps to an outcome (ProjectSpendLimitExceeded → budget_exhausted). */
export const SPEND_LIMIT_FAILURE = 'ProjectSpendLimitExceeded';
export const COST_UNBOUNDED_FAILURE = 'ModelCostUnbounded';

/** A refusal as a stable code and plain words (ADR-0069 codes). */
export function refusal(r: ReserveResult, route: string): { code: string; message: string } {
  switch (r.outcome) {
    case 'limit_exceeded':
      return {
        code: 'project_spend_limit_exceeded',
        message: `project_spend_limit_exceeded: the next call on ${route} needs up to ${usdFromMicros(r.reservedMicros ?? 0)}, but the project's ${r.month} limit of ${usdFromMicros(r.limitMicros ?? 0)} has ${usdFromMicros(Math.max(0, (r.limitMicros ?? 0) - (r.settledMicros ?? 0) - (r.heldMicros ?? 0)))} left (settled ${usdFromMicros(r.settledMicros ?? 0)}, held ${usdFromMicros(r.heldMicros ?? 0)}); no call was made`,
      };
    case 'run_budget_exceeded':
      return {
        code: 'project_spend_limit_exceeded',
        message: `project_spend_limit_exceeded: the next call on ${route} needs up to ${usdFromMicros(r.reservedMicros ?? 0)}, more than the ${usdFromMicros(Math.max(0, (r.runMaxMicros ?? 0) - (r.runUsedMicros ?? 0)))} left of this run's cost budget of ${usdFromMicros(r.runMaxMicros ?? 0)} (${usdFromMicros(r.runUsedMicros ?? 0)} settled or held by its earlier calls); no call was made`,
      };
    case 'unbounded':
      return {
        code: 'model_cost_unbounded',
        message:
          r.binding === 'run'
            ? `model_cost_unbounded: ${route} is a paid route whose usage cannot be bounded before the call, so this run's cost budget cannot be enforced before sending; no call was made`
            : `model_cost_unbounded: ${route} is a paid route whose usage cannot be bounded before the call, and the project has a hard spend limit; no call was made`,
      };
    case 'pool_paid_capped':
      return {
        code: 'model_cost_unbounded',
        message:
          r.binding === 'run'
            ? `model_cost_unbounded: ${route} is a paid route on a private worker pool; pool jobs may run more than once, so this run's cost budget cannot be enforced before sending; no call was made`
            : `model_cost_unbounded: ${route} is a paid route on a private worker pool, which a project with a hard spend limit cannot use (pool jobs may run more than once); no call was made`,
      };
    case 'tariff_disabled':
      return {
        code: 'model_cost_unbounded',
        message: `model_cost_unbounded: an earlier call on ${route} used more than its authorized bound at this price, so the route is disabled for budgeted work until its endpoint changes; no call was made`,
      };
    case 'no_run':
      return { code: 'not_found', message: 'the run is no longer in progress; no call was made' };
    default:
      return {
        code: 'conflict',
        message: `this call attempt was already authorized and may have been sent; it is not sent again`,
      };
  }
}

/** A refusal before any network I/O: the ledger's, or the run's effect fence (ADR-0092). */
export const isSpendRefusal = (e: unknown) =>
  e instanceof ApplicationFailure &&
  [
    SPEND_LIMIT_FAILURE,
    COST_UNBOUNDED_FAILURE,
    'SpendAuthorizationRefused',
    ...FENCE_FAILURES,
  ].includes(e.type ?? '');

export function refusalFailure(r: ReserveResult, route: string): ApplicationFailure {
  const { code, message } = refusal(r, route);
  return ApplicationFailure.nonRetryable(
    message,
    code === 'project_spend_limit_exceeded'
      ? SPEND_LIMIT_FAILURE
      : code === 'model_cost_unbounded'
        ? COST_UNBOUNDED_FAILURE
        : 'SpendAuthorizationRefused',
  );
}

const num = (v: unknown) =>
  typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : undefined;

export interface Authorization {
  key: string;
  bound: ReturnType<typeof callBound>;
  result: ReserveResult;
}

/** Authorizes one physical call; commits before returning. */
export async function reserveCall(
  db: Kysely<DB>,
  env: WorkEnvelope,
  a: {
    key: string;
    step: string;
    attempt: number;
    route: string;
    endpointVersion: number | null;
    pricing: ModelPricing;
    adapter: ModelAdapter | null;
    request: ModelRequest | null;
    pool?: boolean;
  },
  /**
   * Runs in the reserving transaction when the call was reserved, before it commits (ADR-0225
   * item 7: a key-group attempt is claimed together with its reservation). Throwing rolls both
   * back.
   */
  claim?: (trx: Transaction<DB>, reserved: Record<string, unknown>) => Promise<void>,
): Promise<Authorization> {
  const bound = a.adapter && a.request ? callBound(a.adapter, a.request) : null;
  const priced = isPriced(a.pricing);
  const digest = bound ? createHash('sha256').update(bound.body).digest('hex') : null;
  // The insert passes the run's effect fence (0079): a cancelled or expired run is refused here.
  const raw = await fenced(() =>
    withRunTx(db, env, async (trx) => {
      const r = await sql<{ r: Record<string, unknown> }>`
      SELECT auth.model_spend_reserve(${a.key}, ${a.step}, ${a.attempt}, ${a.route},
        ${a.endpointVersion}::integer, ${a.pricing.promptPer1kMicros}::bigint,
        ${a.pricing.completionPer1kMicros}::bigint,
        ${priced && bound ? bound.promptTokens : null}::bigint,
        ${priced && bound ? bound.outputTokens : null}::bigint,
        ${digest}, ${a.pool ?? false}) AS r`.execute(trx);
      const out = r.rows[0]?.r ?? { outcome: 'no_run' };
      if (claim && out.outcome === 'reserved') await claim(trx, out);
      return out;
    }),
  );
  return {
    key: a.key,
    bound,
    result: {
      ...(raw as unknown as ReserveResult),
      reservedMicros: num(raw.reservedMicros),
      settledMicros: num(raw.settledMicros),
      heldMicros: num(raw.heldMicros),
      limitMicros: raw.limitMicros === null ? null : num(raw.limitMicros),
      runUsedMicros: num(raw.runUsedMicros),
      runMaxMicros: num(raw.runMaxMicros),
      binding: raw.binding === 'run' || raw.binding === 'project' ? raw.binding : undefined,
    },
  };
}

const recordable = (id: string | undefined): id is string =>
  typeof id === 'string' && PROVIDER_RESPONSE_ID.test(id);

/**
 * Settles from provider usage at the frozen tariff; idempotent. Returns the settled micros. The
 * provider's response id, when it sent one, is recorded on the reservation first, in the same
 * transaction (ADR-0083: a receipt settles one attempt only).
 */
export async function settleCall(
  db: Kysely<DB>,
  env: WorkEnvelope,
  key: string,
  usage: { promptTokens: number; completionTokens: number; providerResponseId?: string },
): Promise<{ outcome: string; settledMicros: number; exceededBound: boolean }> {
  const r = await withRunTx(db, env, async (trx) => {
    if (recordable(usage.providerResponseId))
      await sql`SELECT auth.model_spend_record_response(${key}, ${usage.providerResponseId})`.execute(
        trx,
      );
    return sql<{ r: Record<string, unknown> }>`
      SELECT auth.model_spend_settle(${key}, ${usage.promptTokens}::bigint,
        ${usage.completionTokens}::bigint) AS r`.execute(trx);
  });
  const out = r.rows[0]?.r ?? {};
  return {
    outcome: String(out.outcome ?? 'not_found'),
    settledMicros: num(out.settledMicros) ?? 0,
    exceededBound: out.exceededBound === true,
  };
}

/** Releases a hold in full: only with proof the request was not sent or was refused unbilled. */
export async function releaseCall(db: Kysely<DB>, env: WorkEnvelope, key: string, note: string) {
  await withRunTx(db, env, (trx) =>
    sql`SELECT auth.model_spend_release(${key}, ${note.slice(0, 500)})`.execute(trx),
  );
}

/**
 * Keeps a hold in full: the call may have been sent and billed. An answer's provider response
 * id, when one arrived, is recorded so its usage record can be matched later (ADR-0083).
 */
export async function keepAmbiguous(
  db: Kysely<DB>,
  env: WorkEnvelope,
  key: string,
  note: string,
  providerResponseId?: string,
) {
  await withRunTx(db, env, async (trx) => {
    if (recordable(providerResponseId))
      await sql`SELECT auth.model_spend_record_response(${key}, ${providerResponseId})`.execute(
        trx,
      );
    await sql`SELECT auth.model_spend_mark_ambiguous(${key}, ${note.slice(0, 500)})`.execute(trx);
  });
}

/** At the end of a run or planning run: every still-open hold becomes ambiguous. */
export async function closeRunHolds(db: Kysely<DB>, env: WorkEnvelope, note: string) {
  await withRunTx(db, env, (trx) =>
    sql`SELECT auth.model_spend_close_run(${note.slice(0, 500)})`.execute(trx),
  );
}

/** The UTC month (YYYY-MM) at this instant. */
export const utcMonthNow = (now = new Date()) =>
  `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

/**
 * One provider call under the ledger (ADR-0069): reserve and commit, then send; settle from the
 * reported usage at the frozen tariff (also when the caller later rejects the output); release
 * in full only when the request provably was not sent or was refused; otherwise (timeout, lost
 * response, 5xx, cancellation in flight, a priced answer without usage) the hold stays in full,
 * ambiguous. A hold authorized in one UTC month and not yet sent when the month ends is released
 * and authorized again in the new month. Refusals throw a non-retryable ApplicationFailure
 * before any network I/O.
 */
export interface ChatCall {
  key: string;
  step: string;
  attempt: number;
  route: string;
  endpointVersion: number | null;
  pricing: ModelPricing;
  adapter: ModelAdapter;
  request: ModelRequest;
}

export async function authorizedChat(
  db: Kysely<DB>,
  env: WorkEnvelope,
  log: Logger,
  a: ChatCall,
  /** The endpoint's key group (ADR-0225 item 7): rotate its references instead. */
  keys?: KeyRotation,
): Promise<{ res: ModelResponse; costMicros: number }> {
  if (keys) return rotatingChat(db, env, log, a, keys);
  let auth = await reserveCall(db, env, a);
  if (auth.result.outcome !== 'reserved') throw refusalFailure(auth.result, a.route);
  if (auth.result.month !== utcMonthNow()) {
    await releaseCall(db, env, auth.key, 'not sent before the UTC month ended; authorized again');
    auth = await reserveCall(db, env, { ...a, key: `${a.key}:m` });
    if (auth.result.outcome !== 'reserved') throw refusalFailure(auth.result, a.route);
  }
  return sendReserved(db, env, log, auth.key, a);
}

/**
 * Sends one reserved call once, then settles from its usage, releases the hold (provably not
 * sent or refused) or keeps it in full (ambiguous).
 */
export async function sendReserved(
  db: Kysely<DB>,
  env: WorkEnvelope,
  log: Logger,
  key: string,
  a: ChatCall,
): Promise<{ res: ModelResponse; costMicros: number }> {
  const quietly = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      // The hold stays held; closing the run turns it ambiguous (counted in full).
      log.warn({ err: e, runId: env.runId, key }, `model spend ${what} not recorded`);
    }
  };
  let res: ModelResponse;
  try {
    res = await a.adapter.chat(a.request);
  } catch (e) {
    const delivery = e instanceof ModelError ? e.delivery : 'unknown';
    const note = `${delivery === 'unknown' ? 'may have been billed' : delivery}: ${
      e instanceof Error ? e.message : 'model call failed'
    }`;
    const responseId = e instanceof ModelError ? e.providerResponseId : undefined;
    await quietly(delivery === 'unknown' ? 'hold' : 'release', () =>
      delivery === 'unknown'
        ? keepAmbiguous(db, env, key, note, responseId)
        : releaseCall(db, env, key, note),
    );
    throw e;
  }
  if (isPriced(a.pricing) && res.usageReported === false) {
    await quietly('hold', () =>
      keepAmbiguous(
        db,
        env,
        key,
        'the provider reported no usage for a priced call',
        res.providerResponseId,
      ),
    );
    throw new ModelError(
      'model endpoint reported no token usage, so a priced route cannot be metered',
      false,
      'unknown',
      res.providerResponseId,
    );
  }
  let costMicros = callCostMicros(res, a.pricing);
  await quietly('settlement', async () => {
    const s = await settleCall(db, env, key, res);
    if (s.outcome === 'settled' || s.outcome === 'already_settled') costMicros = s.settledMicros;
    if (s.exceededBound)
      log.warn({ runId: env.runId, route: a.route }, 'model usage exceeded its authorized bound');
  });
  return { res, costMicros };
}
