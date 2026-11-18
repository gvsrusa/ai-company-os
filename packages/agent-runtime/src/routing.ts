/**
 * Model routing (PRD RUN-008, RUN-009, NFR-010; ADR-0034).
 *
 * `ordered` keeps the agent's configured order (preferred first). `observed` orders routes by
 * the human review acceptance rate (once a route has MIN_SAMPLES reviewed runs), then measured
 * success rate, then median latency, then cost, from the last calls of the same company; a route
 * with fewer than MIN_SAMPLES call observations keeps its configured position.
 */
export type RoutingMode = 'ordered' | 'observed';

export const MIN_SAMPLES = 5;
export const STATS_WINDOW = 50;

export interface RouteStats {
  route: string;
  samples: number;
  /** 0..1 over all sampled calls. */
  successRate: number;
  /** Median latency of successful calls; null when none succeeded. */
  p50LatencyMs: number | null;
  /** Mean cost per call in micro-dollars. */
  meanCostMicros: number;
  /** Reviewed runs of this route (accepted or sent back), last STATS_WINDOW; absent = none. */
  reviewSamples?: number;
  /** Accepted / reviewed, 0..1. */
  reviewAcceptRate?: number;
}

/** Without enough reviews a route is neither rewarded nor punished: a neutral 0.5. */
export const NEUTRAL_REVIEW_RATE = 0.5;

export function effectiveReviewRate(s: RouteStats): number {
  return (s.reviewSamples ?? 0) >= MIN_SAMPLES
    ? (s.reviewAcceptRate ?? NEUTRAL_REVIEW_RATE)
    : NEUTRAL_REVIEW_RATE;
}

function compare(a: RouteStats, b: RouteStats): number {
  const ra = effectiveReviewRate(a);
  const rb = effectiveReviewRate(b);
  if (ra !== rb) return rb - ra;
  if (a.successRate !== b.successRate) return b.successRate - a.successRate;
  const la = a.p50LatencyMs ?? Number.POSITIVE_INFINITY;
  const lb = b.p50LatencyMs ?? Number.POSITIVE_INFINITY;
  if (la !== lb) return la < lb ? -1 : 1;
  return a.meanCostMicros - b.meanCostMicros;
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
  const configured = [...new Set(routes)];
  if (mode === 'ordered') return configured;
  const byRoute = new Map(stats.map((s) => [s.route, s]));
  const measured = configured
    .map((r) => byRoute.get(r))
    .filter((s): s is RouteStats => s !== undefined && s.samples >= MIN_SAMPLES);
  const ranked = [...measured].sort(compare).map((s) => s.route);
  const isMeasured = new Set(ranked);
  let next = 0;
  return configured.map((r) => (isMeasured.has(r) ? (ranked[next++] ?? r) : r));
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
  const next = routes[index + 1];
  if (next === undefined) return { fallback: false, reason: 'no further route is configured' };
  if (!allowed.includes(next))
    return {
      fallback: false,
      reason: `the next route ${next} is not allowed by the execution policy`,
    };
  return { fallback: true, index: index + 1, route: next };
}
