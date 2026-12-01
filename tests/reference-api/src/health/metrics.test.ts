import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { esc, HttpMetrics, renderGauges, routeTemplate } from './metrics.js';

describe('Prometheus exposition (NFR-008)', () => {
  it('buckets latencies cumulatively and classes statuses', () => {
    const m = new HttpMetrics();
    m.observe('/v1/tasks/:taskId', 'GET', 200, 0.004);
    m.observe('/v1/tasks/:taskId', 'GET', 201, 0.3);
    m.observe('/v1/tasks/:taskId', 'GET', 503, 42);
    m.observe('/v1/tasks/:taskId', 'BREW', 418, 0.01);
    const t = m.render();
    const l = 'route="/v1/tasks/:taskId",method="GET"';
    expect(t).toContain(
      'http_requests_total{route="/v1/tasks/:taskId",method="GET",status_class="2xx"} 2',
    );
    expect(t).toContain(
      'http_requests_total{route="/v1/tasks/:taskId",method="GET",status_class="5xx"} 1',
    );
    expect(t).toContain(
      'http_requests_total{route="/v1/tasks/:taskId",method="OTHER",status_class="4xx"} 1',
    );
    expect(t).toContain(`http_request_duration_seconds_bucket{${l},le="0.005"} 1`);
    expect(t).toContain(`http_request_duration_seconds_bucket{${l},le="0.25"} 1`);
    expect(t).toContain(`http_request_duration_seconds_bucket{${l},le="0.5"} 2`);
    expect(t).toContain(`http_request_duration_seconds_bucket{${l},le="10"} 2`);
    expect(t).toContain(`http_request_duration_seconds_bucket{${l},le="+Inf"} 3`);
    expect(t).toContain(`http_request_duration_seconds_count{${l}} 3`);
    expect(t).toContain(`http_request_duration_seconds_sum{${l}} 42.304`);
  });

  it('escapes label values', () => {
    expect(esc('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
  });

  it('takes the route template from the matched route, else unmatched', () => {
    expect(routeTemplate({ route: { path: '/v1/x/:id' }, baseUrl: '' } as unknown as Request)).toBe(
      '/v1/x/:id',
    );
    expect(routeTemplate({ baseUrl: '' } as unknown as Request)).toBe('unmatched');
  });

  it('omits never-succeeded loops and reports lag 0 with an empty outbox', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    const t = renderGauges(null, {
      outboxUnpublished: 0,
      outboxOldestUnpublishedAt: null,
      relayLastSuccessAt: null,
      schedulerLastSuccessAt: new Date('2026-11-17T11:59:00Z'),
      observedAt: now,
    });
    expect(t).toContain('outbox_lag_seconds 0\n');
    expect(t).not.toMatch(/^outbox_relay_last_success_timestamp_seconds /m);
    expect(t).toContain('reconciliation_scheduler_last_success_timestamp_seconds 1794916740\n');
    expect(renderGauges(null, null)).toContain('aicos_operational_metrics_up 0\n');
  });
});
