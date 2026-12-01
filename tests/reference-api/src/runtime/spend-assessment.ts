import { sql, type Transaction } from 'kysely';
import { parseOpenAICompatibleRoute } from '@aicos/agent-runtime';
import { DomainError, usdFromMicros } from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';
import type { LedgerWorkerState } from './ledger-workers.js';

type Trx = Transaction<Schema>;

/**
 * Read-only spend assessment shared by run preview/start and plan creation (ADR-0069,
 * ADR-0083). It only diagnoses what the worker would certainly refuse; the worker's
 * reservation per call stays authoritative (the balance may change, a fallback's cost is not
 * known in advance).
 */

/** The hard limit binding the project this UTC month, with the ledger head. */
export async function spendLimitNow(trx: Trx, projectId: string) {
  const r = await sql<{ month: string; limit: string; settled: string; held: string }>`
    SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC'), 'YYYY-MM') AS month,
           l.limit_micros::text AS limit,
           coalesce(m.settled_micros, 0)::text AS settled,
           coalesce(m.held_micros, 0)::text AS held
      FROM project_spend_limits l
      LEFT JOIN project_spend_months m
        ON m.project_id = l.project_id
       AND m.month = date_trunc('month', now() AT TIME ZONE 'UTC')::date
     WHERE l.project_id = ${projectId}
       AND l.effective_month <= date_trunc('month', now() AT TIME ZONE 'UTC')::date`.execute(trx);
  const row = r.rows[0];
  if (!row) return null;
  const limit = Number(row.limit);
  const settled = Number(row.settled);
  const held = Number(row.held);
  return { month: row.month, limit, settled, held, available: limit - settled - held };
}

/** Routes priced above zero: an `openai-compatible` route at its endpoint's price. */
export async function paidRoutes(trx: Trx, companyId: string, routes: string[]): Promise<string[]> {
  const aliases = routes.flatMap((r) => {
    const c = parseOpenAICompatibleRoute(r);
    return c ? [{ route: r, alias: c.alias }] : [];
  });
  if (!aliases.length) return [];
  const priced = await trx
    .selectFrom('model_endpoints')
    .select('alias')
    .where('company_id', '=', companyId)
    .where(
      'alias',
      'in',
      aliases.map((a) => a.alias),
    )
    .where((eb) =>
      eb.or([
        eb('price_per_1k_prompt_micros', '>', 0),
        eb('price_per_1k_completion_micros', '>', 0),
      ]),
    )
    .execute();
  const paid = new Set(priced.map((p) => p.alias));
  return aliases.filter((a) => paid.has(a.alias)).map((a) => a.route);
}

/**
 * A planning run that can only use paid routes on a project whose limit has nothing left is
 * refused before its draft exists: every paid call reserves at least one micro-dollar, so the
 * worker would refuse each route without a request. A free route, or money left, proceeds.
 */
export async function assertPlanAffordable(
  trx: Trx,
  companyId: string,
  projectId: string,
  routes: string[],
): Promise<void> {
  const spend = await spendLimitNow(trx, projectId);
  if (!spend || spend.available > 0 || routes.length === 0) return;
  const paid = await paidRoutes(trx, companyId, routes);
  if (paid.length < routes.length) return;
  throw new DomainError(
    'project_spend_limit_exceeded',
    `This project's hard spend limit of ${usdFromMicros(spend.limit)} for ${spend.month} is used up (${usdFromMicros(spend.settled)} settled, ${usdFromMicros(spend.held)} held), and every model this planner may use is paid (${paid.join(', ')}). No plan draft was created and no model was called. Raise the limit on the Usage page, wait for the next month, or plan with a free model.`,
    {
      month: spend.month,
      limitMicros: spend.limit,
      settledMicros: spend.settled,
      heldMicros: spend.held,
    },
  );
}

/** Plain words for spend-ledger worker availability (ADR-0081 poller observation). */
export function ledgerWorkerMessage(state: LedgerWorkerState): string | null {
  if (state === 'offline')
    return 'No spend-ledger worker has been seen in the last 2 minutes. You can still queue this work: it waits in the queue and starts when a worker with the spend ledger is running. It is never handed to an older worker.';
  if (state === 'unknown')
    return 'Worker availability is unknown: the execution service could not be asked. You can still queue this work; it starts when a worker with the spend ledger is running.';
  return null;
}
