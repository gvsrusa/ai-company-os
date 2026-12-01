import type { Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type { PlanDraftPreview } from '@aicos/contracts';
import { DomainError, poolJobRelease, poolWorkerLacks } from '@aicos/domain';
import { parseOpenAICompatibleRoute } from '@aicos/agent-runtime';
import { vaultSecretName } from '@aicos/integrations';
import type { AgentsTable, DB as Schema, ObjectivesTable } from '@aicos/database';
import { DEFAULT_POLICY } from '../runtime/runtime.service.js';
import { assertPlanAffordable } from '../runtime/spend-assessment.js';
import { onlinePoolVersions } from '../runtime/pool-worker-version.js';

type Trx = Transaction<Schema>;
type Preview = z.infer<typeof PlanDraftPreview>;
export type RouteVerdict = Preview['routes'][number];

/** What the checks reached, so a refused preview still names what it describes. */
export interface EligibilityTrail {
  agentVersion: number | null;
  execution: 'platform' | 'pool' | null;
  workerPool: { id: string; name: string } | null;
  routes: RouteVerdict[];
}
export const emptyTrail = (): EligibilityTrail => ({
  agentVersion: null,
  execution: null,
  workerPool: null,
  routes: [],
});

const refuse = (
  code: ConstructorParameters<typeof DomainError>[0],
  detail: string,
  remedy: string,
  extra: Record<string, unknown> = {},
) => new DomainError(code, `${detail} ${remedy}`, { ...extra, remedy });

/**
 * ADR-0148: a pool planner's routes as its planning call would use them (apps/worker
 * planning-pool `endpointFor`, in the same order): an OpenAI-compatible route needs an endpoint
 * of the company; a secret-store (`vault:`) credential is never sent to a pool, so the worker
 * passes that route over; an `env:` credential is resolved by the pool host, which the platform
 * cannot see, so it is reported as such and never as verified. Other routes are resolved by the
 * pool itself.
 */
async function poolRoutes(trx: Trx, companyId: string, routes: string[]): Promise<RouteVerdict[]> {
  const aliases = routes
    .map((r) => parseOpenAICompatibleRoute(r)?.alias)
    .filter((a): a is string => typeof a === 'string');
  const endpoints = aliases.length
    ? await trx
        .selectFrom('model_endpoints')
        .select(['alias', 'credential_ref'])
        .where('company_id', '=', companyId)
        .where('alias', 'in', aliases)
        .execute()
    : [];
  const byAlias = new Map(endpoints.map((e) => [e.alias, e]));
  return routes.map((route): RouteVerdict => {
    const c = parseOpenAICompatibleRoute(route);
    if (!c)
      return {
        route,
        state: 'usable',
        note: 'Resolved by the private worker from its own configuration.',
      };
    const e = byAlias.get(c.alias);
    if (!e)
      return {
        route,
        state: 'unavailable',
        note: `No model endpoint "${c.alias}" is configured for this company.`,
      };
    if (e.credential_ref !== null && vaultSecretName(e.credential_ref) !== null)
      return {
        route,
        state: 'skipped',
        note: `The endpoint "${e.alias}" uses ${e.credential_ref}, a secret-store credential that is never sent to a private worker pool.`,
      };
    return {
      route,
      state: 'usable',
      note:
        e.credential_ref === null
          ? `The endpoint "${e.alias}" needs no credential.`
          : `The pool's host must set ${e.credential_ref.replace(/^env:/, '')}; the platform cannot see whether it does.`,
    };
  });
}

/**
 * ADR-0143/0148: the planner's private worker pool, checked for a planning call: pools enabled,
 * the pool active, and a worker online whose release can make a tool-free planning call (a
 * planning call is leased once, so only a recognized release that has the feature takes it).
 */
async function plannerPool(
  trx: Trx,
  poolsEnabled: boolean,
  plannerName: string,
  poolId: string,
  trail: EligibilityTrail,
) {
  if (!poolsEnabled)
    throw refuse(
      'conflict',
      `${plannerName} runs on a private worker pool, and private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true).`,
      'Choose a planner on the platform worker, or enable private worker pools.',
    );
  const pool = await trx
    .selectFrom('worker_pools')
    .select(['id', 'name', 'status'])
    .where('id', '=', poolId)
    .executeTakeFirst();
  if (pool) trail.workerPool = { id: pool.id, name: pool.name };
  if (!pool || pool.status !== 'active')
    throw refuse(
      'conflict',
      `${plannerName} runs on a private worker pool that was revoked;`,
      'assign another pool or the platform worker to plan.',
    );
  const online = (await onlinePoolVersions(trx, [pool.id])).get(pool.id) ?? [];
  const release = poolJobRelease(['plan_call']);
  if (online.length === 0)
    throw refuse(
      'pool_offline',
      `No worker of the private worker pool "${pool.name}" has been seen recently, and ${plannerName} plans there.`,
      `Start a worker of the pool (${release} or later), then draft the plan again.`,
      { poolId: pool.id, requiredVersion: release },
    );
  if (!online.some((v) => !poolWorkerLacks(v.version).includes('plan_call')))
    throw refuse(
      'pool_worker_outdated',
      `The workers of the private worker pool "${pool.name}" cannot make a planning call: ${plannerName} plans there, which needs ${release} or later (running now: ${online.map((v) => v.version).join(', ')}).`,
      'Upgrade a worker of the pool, then draft the plan again.',
      { poolId: pool.id, requiredVersion: release, onlineVersions: online.map((v) => v.version) },
    );
  return pool;
}

const CLOSED = new Set(['achieved', 'abandoned']);

/**
 * ADR-0148: whether `agentId` may draft a plan for `projectId` of the objective now, as one set
 * of checks for the preview, the create and "Generate again". In order: the objective (404); the
 * project, a project of the objective's company linked to it (a foreign, unlinked or unknown
 * project is the same 404); the objective open and the project not archived; the planner active;
 * its private worker pool usable for a planning call; the execution policy allowing its routes;
 * on a pool, a route the pool can use; a project budget that can pay. Throws the first refusal
 * (a DomainError whose `extra.remedy` says what to do).
 *
 * `lock` (create): the objective and project rows are read FOR SHARE, so an archival, unlink or
 * objective change committed first is seen here and one that comes later waits for this
 * transaction: a plan is never created for a scope that was closed while it was checked.
 */
export async function planEligibility(
  trx: Trx,
  poolsEnabled: boolean,
  objectiveId: string,
  input: { projectId: string; agentId: string },
  opts: { lock: boolean; trail?: EligibilityTrail },
) {
  const trail = opts.trail ?? emptyTrail();
  let oq = trx.selectFrom('objectives').selectAll().where('id', '=', objectiveId);
  if (opts.lock) oq = oq.forShare();
  const o: Selectable<ObjectivesTable> | undefined = await oq.executeTakeFirst();
  if (!o) throw new DomainError('not_found', 'The requested resource was not found.');
  let pq = trx
    .selectFrom('projects')
    .select(['id', 'name', 'objective_id', 'status', 'version'])
    .where('id', '=', input.projectId)
    .where('company_id', '=', o.company_id);
  if (opts.lock) pq = pq.forShare();
  const project = await pq.executeTakeFirst();
  if (!project || project.objective_id !== objectiveId)
    throw new DomainError(
      'not_found',
      'The project was not found among the projects linked to this objective.',
    );
  if (CLOSED.has(o.status))
    throw refuse(
      'plan_scope_unavailable',
      `The objective is ${o.status}, so no plan can be drafted for it.`,
      'Draft plans for an open objective.',
      { objectiveStatus: o.status },
    );
  if (project.status === 'archived')
    throw refuse(
      'plan_scope_unavailable',
      `${project.name} is archived, so no plan can be drafted for it.`,
      'Restore the project, or choose another linked project.',
      { projectStatus: project.status },
    );
  const agent: Selectable<AgentsTable> | undefined = await trx
    .selectFrom('agents')
    .selectAll()
    .where('id', '=', input.agentId)
    .where('company_id', '=', o.company_id)
    .executeTakeFirst();
  if (!agent) throw new DomainError('not_found', 'The agent was not found in this company.');
  trail.agentVersion = agent.version;
  trail.execution = agent.worker_pool_id ? 'pool' : 'platform';
  if (agent.status !== 'active')
    throw refuse(
      'conflict',
      `${agent.name} is ${agent.status} and cannot plan.`,
      'Resume the employee on AI employees, or choose another planner.',
    );
  const pool = agent.worker_pool_id
    ? await plannerPool(trx, poolsEnabled, agent.name, agent.worker_pool_id, trail)
    : null;
  const p = await trx
    .selectFrom('execution_policies')
    .selectAll()
    .where('company_id', '=', o.company_id)
    .executeTakeFirst();
  const policy = p
    ? {
        allowedModelRoutes: p.allowed_model_routes,
        routing: p.routing,
        maxTotalTokens: p.max_total_tokens,
        maxCostMicros: Number(p.max_cost_micros),
        maxDurationSeconds: p.max_duration_seconds,
      }
    : DEFAULT_POLICY;
  const allowed = agent.model_routes.filter((r) => policy.allowedModelRoutes.includes(r));
  if (
    allowed.length === 0 ||
    (policy.routing === 'ordered' && allowed[0] !== agent.model_routes[0])
  )
    throw refuse(
      'conflict',
      `${agent.name}'s model ${policy.routing === 'ordered' ? `route ${agent.model_routes[0] ?? ''} is` : 'routes are'} not allowed by the company execution policy.`,
      'Allow the route in the execution policy, or change the employee’s model routes.',
    );
  trail.routes = pool
    ? await poolRoutes(trx, o.company_id, allowed)
    : allowed.map((route) => ({ route, state: 'usable' as const, note: null }));
  if (pool) {
    // The worker passes over a skipped route and fails the plan at the first unavailable one.
    const first = trail.routes.find((r) => r.state !== 'skipped');
    if (!first)
      throw refuse(
        'plan_route_unavailable',
        `Every model route ${agent.name} may use on the private worker pool "${pool.name}" has a secret-store credential, which a pool is never sent, so its planning call could not be made.`,
        'Point the model endpoint at an env: credential that the pool host sets, or plan with a platform employee.',
        { poolId: pool.id, routes: trail.routes.map((r) => r.route) },
      );
    if (first.state === 'unavailable')
      throw refuse(
        'plan_route_unavailable',
        `Model route ${first.route} of ${agent.name} cannot be used on the private worker pool "${pool.name}": ${first.note ?? 'it is not configured'}`,
        'Add the model endpoint for the route, or change the employee’s model routes.',
        { poolId: pool.id, route: first.route },
      );
  }
  // ADR-0083: a provably unaffordable paid-only plan is refused before its draft exists.
  await assertPlanAffordable(trx, o.company_id, project.id, allowed);
  return { objective: o, project, agent, pool, policy, allowed };
}
