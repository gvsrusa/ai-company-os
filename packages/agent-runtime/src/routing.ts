import {
  orderModelRoutes,
  nextModelFallback,
  routeReviewRate,
  ROUTE_MIN_SAMPLES,
  ROUTE_NEUTRAL_REVIEW_RATE,
  type ObservedRouteStats,
} from '@aicos/backend-native';

/**
 * Model routing (PRD RUN-008, RUN-009, NFR-010; ADR-0034).
 *
 * `ordered` keeps the agent's configured order (preferred first). `observed` orders routes by
 * the human review acceptance rate (once a route has MIN_SAMPLES reviewed runs), then measured
 * success rate, then median latency, then cost, from the last calls of the same company; a route
 * with fewer than MIN_SAMPLES call observations keeps its configured position.
 */
export type RoutingMode = 'ordered' | 'observed';

export const MIN_SAMPLES = ROUTE_MIN_SAMPLES;
export const STATS_WINDOW = 50;

export type RouteStats = ObservedRouteStats;

/** Without enough reviews a route is neither rewarded nor punished: a neutral 0.5. */
export const NEUTRAL_REVIEW_RATE = ROUTE_NEUTRAL_REVIEW_RATE;

export function effectiveReviewRate(s: RouteStats): number {
  return routeReviewRate(s.reviewSamples, s.reviewAcceptRate);
}

/**
 * Returns the routes in the order a run should try them. In `observed` mode only routes with
 * enough samples are re-ranked, among the positions they already occupy; the others stay put.
 * Ties keep the configured order (stable sort).
 */
export function orderRoutes(
  routes: readonly string[],
  mode: RoutingMode,
  stats: readonly RouteStats[],
): string[] {
  return orderModelRoutes(routes, mode === 'observed', mode === 'ordered' ? [] : stats);
}

export type FallbackDecision =
  { fallback: true; index: number; route: string } | { fallback: false; reason: string };

/**
 * After the route at `index` was unavailable: the next route in the run's list, only when the
 * company policy allows it. Never skips ahead and never leaves the policy (NFR-010).
 */
export function nextFallback(
  routes: readonly string[],
  index: number,
  allowed: readonly string[],
): FallbackDecision {
  return nextModelFallback(routes, index, allowed);
}
