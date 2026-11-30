import {
  NativeHttpMetrics as HttpMetrics,
  escapeMetricLabel as esc,
  renderMetricGauges,
} from '@aicos/backend-native';
export { HttpMetrics, esc };
import type { NextFunction, Request, Response } from 'express';

/**
 * Hand-written Prometheus text exposition (format 0.0.4) for the control plane (NFR-008,
 * ADR-0043). No client library: a counter, one fixed-bucket histogram and a few gauges.
 *
 * Labels are bounded: `route` is the matched route TEMPLATE (`/v1/tasks/:id`), never the raw
 * path, and anything that matched no route is `unmatched`; `method` is one of the HTTP methods
 * the API serves (else `OTHER`); `status_class` is `1xx`…`5xx`.
 */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

/** A sample value: finite numbers as-is (no exponent surprises for integers), else NaN. */
export function num(v: number): string {
  return Number.isFinite(v) ? String(v) : 'NaN';
}

/** The matched route template for a finished request, or `unmatched`. */
export function routeTemplate(req: Request): string {
  const path: unknown = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof path !== 'string') return 'unmatched';
  return `${req.baseUrl ?? ''}${path}` || 'unmatched';
}

/** Express middleware: times every request and records it when the response finishes. */
export function metricsMiddleware(metrics: HttpMetrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const started = process.hrtime.bigint();
    let done = false;
    const record = () => {
      if (done) return;
      done = true;
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      metrics.observe(routeTemplate(req), req.method, res.statusCode, seconds);
    };
    // Only answered requests count; a client that hangs up before the answer has no status.
    res.once('finish', record);
    next();
  };
}

export interface OperationalSample {
  outboxUnpublished: number;
  outboxOldestUnpublishedAt: Date | null;
  relayLastSuccessAt: Date | null;
  schedulerLastSuccessAt: Date | null;
  observedAt: Date;
}

export interface PoolSample {
  total: number;
  idle: number;
  waiting: number;
  max: number;
}

/** Gauges share their Prometheus representation with the standalone Rust server. */
export function renderGauges(pool: PoolSample | null, ops: OperationalSample | null): string {
  return renderMetricGauges(
    pool,
    ops && {
      outbox: ops.outboxUnpublished,
      observedMs: ops.observedAt.getTime(),
      oldestMs: ops.outboxOldestUnpublishedAt?.getTime(),
      relayMs: ops.relayLastSuccessAt?.getTime(),
      schedulerMs: ops.schedulerLastSuccessAt?.getTime(),
    },
  );
}
