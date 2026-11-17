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

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

interface Histogram {
  route: string;
  method: string;
  /** Per-bucket (non-cumulative) counts; the last slot is +Inf. */
  buckets: number[];
  sum: number;
  count: number;
}

export class HttpMetrics {
  private readonly requests = new Map<
    string,
    { route: string; method: string; statusClass: string; n: number }
  >();
  private readonly durations = new Map<string, Histogram>();

  observe(route: string, method: string, status: number, seconds: number): void {
    const m = METHODS.has(method) ? method : 'OTHER';
    const statusClass = status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'other';
    const rk = `${route}\u0000${m}\u0000${statusClass}`;
    const r = this.requests.get(rk);
    if (r) r.n += 1;
    else this.requests.set(rk, { route, method: m, statusClass, n: 1 });

    const hk = `${route}\u0000${m}`;
    let h = this.durations.get(hk);
    if (!h) {
      h = {
        route,
        method: m,
        buckets: new Array(DURATION_BUCKETS.length + 1).fill(0),
        sum: 0,
        count: 0,
      };
      this.durations.set(hk, h);
    }
    const i = DURATION_BUCKETS.findIndex((b) => seconds <= b);
    const slot = i === -1 ? DURATION_BUCKETS.length : i;
    h.buckets[slot] = (h.buckets[slot] ?? 0) + 1;
    h.sum += seconds;
    h.count += 1;
  }

  render(): string {
    const out: string[] = [
      '# HELP http_requests_total HTTP requests answered by the API, by route template, method and status class.',
      '# TYPE http_requests_total counter',
    ];
    for (const r of sorted(this.requests))
      out.push(
        `http_requests_total{route="${esc(r.route)}",method="${r.method}",status_class="${r.statusClass}"} ${r.n}`,
      );
    out.push(
      '# HELP http_request_duration_seconds Time to answer an HTTP request, by route template and method.',
      '# TYPE http_request_duration_seconds histogram',
    );
    for (const h of sorted(this.durations)) {
      const labels = `route="${esc(h.route)}",method="${h.method}"`;
      let cumulative = 0;
      DURATION_BUCKETS.forEach((b, i) => {
        cumulative += h.buckets[i] ?? 0;
        out.push(`http_request_duration_seconds_bucket{${labels},le="${b}"} ${cumulative}`);
      });
      out.push(`http_request_duration_seconds_bucket{${labels},le="+Inf"} ${h.count}`);
      out.push(`http_request_duration_seconds_sum{${labels}} ${num(h.sum)}`);
      out.push(`http_request_duration_seconds_count{${labels}} ${h.count}`);
    }
    return out.join('\n') + '\n';
  }
}

function sorted<T>(m: Map<string, T>): T[] {
  return [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

/** Label value escaping per the exposition format: backslash, double quote and newline. */
export function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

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

const seconds = (d: Date) => num(d.getTime() / 1000);

/** Gauges read at scrape time: the database pool and the platform loops (outbox, scheduler). */
export function renderGauges(pool: PoolSample | null, ops: OperationalSample | null): string {
  const out: string[] = [];
  if (pool) {
    out.push(
      '# HELP db_pool_connections Database connections held by this API process, by state.',
      '# TYPE db_pool_connections gauge',
      `db_pool_connections{state="total"} ${pool.total}`,
      `db_pool_connections{state="idle"} ${pool.idle}`,
      `db_pool_connections{state="busy"} ${pool.total - pool.idle}`,
      '# HELP db_pool_max_connections Configured maximum pool size.',
      '# TYPE db_pool_max_connections gauge',
      `db_pool_max_connections ${pool.max}`,
      '# HELP db_pool_waiting_requests Queries waiting for a free database connection.',
      '# TYPE db_pool_waiting_requests gauge',
      `db_pool_waiting_requests ${pool.waiting}`,
    );
  }
  out.push(
    '# HELP aicos_operational_metrics_up 1 when the database answered the operational metrics query.',
    '# TYPE aicos_operational_metrics_up gauge',
    `aicos_operational_metrics_up ${ops ? 1 : 0}`,
  );
  if (ops) {
    const lag = ops.outboxOldestUnpublishedAt
      ? Math.max(0, (ops.observedAt.getTime() - ops.outboxOldestUnpublishedAt.getTime()) / 1000)
      : 0;
    out.push(
      '# HELP outbox_unpublished_events Outbox events not yet published (all tenants).',
      '# TYPE outbox_unpublished_events gauge',
      `outbox_unpublished_events ${ops.outboxUnpublished}`,
      '# HELP outbox_lag_seconds Age of the oldest unpublished outbox event; 0 when none is pending.',
      '# TYPE outbox_lag_seconds gauge',
      `outbox_lag_seconds ${num(lag)}`,
    );
    // No sample until the loop has succeeded once: an absent series, never a made-up time.
    out.push(
      "# HELP outbox_relay_last_success_timestamp_seconds Unix time of the outbox relay's last successful pass.",
      '# TYPE outbox_relay_last_success_timestamp_seconds gauge',
    );
    if (ops.relayLastSuccessAt)
      out.push(`outbox_relay_last_success_timestamp_seconds ${seconds(ops.relayLastSuccessAt)}`);
    out.push(
      "# HELP reconciliation_scheduler_last_success_timestamp_seconds Unix time of the reconciliation scheduler's last successful pass.",
      '# TYPE reconciliation_scheduler_last_success_timestamp_seconds gauge',
    );
    if (ops.schedulerLastSuccessAt)
      out.push(
        `reconciliation_scheduler_last_success_timestamp_seconds ${seconds(ops.schedulerLastSuccessAt)}`,
      );
  }
  return out.join('\n') + '\n';
}
