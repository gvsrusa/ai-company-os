import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMgmtServer } from '../../apps/api/src/health/mgmt-server.js';
import { DURATION_BUCKETS } from '../../apps/api/src/health/metrics.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * NFR-008: `GET /metrics` on the management port in the Prometheus text format: request counts
 * and latency histograms per route TEMPLATE and status class, database pool gauges, the outbox
 * backlog and the platform loops' last successful pass. Never on the public API port.
 */
let db: TestDatabase;
let api: TestApi;
let alice: ApiClient;
let tenant: string;
let mgmt: Server;
let mgmtUrl: string;

async function scrape() {
  const res = await fetch(`${mgmtUrl}/metrics`);
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
}

/** Sample value for an exact series line (`name{labels}`), or undefined when absent. */
function sample(text: string, series: string): number | undefined {
  const line = text.split('\n').find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'metrics-tenant');
  mgmt = createMgmtServer(api.deps.db, { metrics: api.deps.metrics! });
  await new Promise<void>((r) => mgmt.listen(0, '127.0.0.1', r));
  mgmtUrl = `http://127.0.0.1:${(mgmt.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await new Promise((r) => mgmt?.close(r));
  await api?.close();
  await db?.drop();
});

describe('management /metrics (NFR-008)', () => {
  it('counts requests by route template and status class, never by raw path', async () => {
    const h = { 'X-Tenant-Id': tenant };
    const before = await scrape();
    const series = (cls: string) =>
      `http_requests_total{route="/v1/companies/:companyId",method="GET",status_class="${cls}"}`;
    const base4 = sample(before.text, series('4xx')) ?? 0;
    // Three different ids, one template: 404 for unknown companies in this tenant.
    for (let i = 0; i < 3; i++) await alice.get(`/v1/companies/${randomUUID()}`, h).expect(404);
    await api.anon.get('/no/such/path').expect(404);
    await api.anon.get(`/no/such/${randomUUID()}`).expect(404);
    await api.anon.get('/health/live').expect(200);

    const m = await scrape();
    expect(m.status).toBe(200);
    expect(m.type).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(sample(m.text, series('4xx'))).toBe(base4 + 3);
    expect(
      sample(m.text, 'http_requests_total{route="unmatched",method="GET",status_class="4xx"}'),
    ).toBeGreaterThanOrEqual(2);
    expect(
      sample(m.text, 'http_requests_total{route="/health/live",method="GET",status_class="2xx"}'),
    ).toBeGreaterThanOrEqual(1);
    // No raw path or id ever becomes a label value.
    expect(m.text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(m.text).not.toContain('/no/such');
  });

  it('exposes a well-formed cumulative latency histogram per route template', async () => {
    const { text } = await scrape();
    const labels = 'route="/v1/companies/:companyId",method="GET"';
    const counts = [...DURATION_BUCKETS.map(String), '+Inf'].map((le) =>
      sample(text, `http_request_duration_seconds_bucket{${labels},le="${le}"}`)!,
    );
    expect(counts.every((c) => Number.isInteger(c))).toBe(true);
    for (let i = 1; i < counts.length; i++)
      expect(counts[i]).toBeGreaterThanOrEqual(counts[i - 1]!);
    const count = sample(text, `http_request_duration_seconds_count{${labels}}`);
    expect(counts.at(-1)).toBe(count);
    expect(count).toBeGreaterThanOrEqual(3);
    expect(sample(text, `http_request_duration_seconds_sum{${labels}}`)).toBeGreaterThan(0);
    // Exposition format: every sample line is `name{labels} value` or `name value`, each family
    // has HELP and TYPE.
    for (const line of text.trimEnd().split('\n')) {
      if (line.startsWith('#')) expect(line).toMatch(/^# (HELP|TYPE) [a-z_]+ .+$/);
      else
        expect(line).toMatch(
          /^[a-z_]+(\{[a-z_]+="[^"\n]*"(,[a-z_]+="[^"\n]*")*\})? (-?[0-9.e+-]+|NaN)$/,
        );
    }
    for (const fam of [
      'http_requests_total counter',
      'http_request_duration_seconds histogram',
      'db_pool_connections gauge',
      'db_pool_waiting_requests gauge',
      'outbox_lag_seconds gauge',
      'outbox_unpublished_events gauge',
    ])
      expect(text).toContain(`# TYPE ${fam}`);
  });

  it('reports the database pool of the API process', async () => {
    const { text } = await scrape();
    const total = sample(text, 'db_pool_connections{state="total"}')!;
    const idle = sample(text, 'db_pool_connections{state="idle"}')!;
    expect(total).toBeGreaterThanOrEqual(1);
    expect(idle).toBeLessThanOrEqual(total);
    expect(sample(text, 'db_pool_connections{state="busy"}')).toBe(total - idle);
    expect(sample(text, 'db_pool_max_connections')).toBe(4);
    expect(sample(text, 'db_pool_waiting_requests')).toBe(0);
  });

  it('reports the outbox lag and the loops’ last success from the database, as aggregates', async () => {
    // Everything published so far: lag 0.
    await db.su.query(`UPDATE outbox_events SET published_at = now() WHERE published_at IS NULL`);
    let { text } = await scrape();
    expect(sample(text, 'aicos_operational_metrics_up')).toBe(1);
    expect(sample(text, 'outbox_unpublished_events')).toBe(0);
    expect(sample(text, 'outbox_lag_seconds')).toBe(0);
    // Never succeeded yet: no sample (absent), never an invented time.
    expect(text).not.toMatch(/^outbox_relay_last_success_timestamp_seconds /m);
    expect(text).not.toMatch(/^reconciliation_scheduler_last_success_timestamp_seconds /m);

    // Two unpublished events, the oldest created 120 s ago (another tenant's included).
    const t = await db.su.query<{ id: string }>(`SELECT id FROM tenants LIMIT 1`);
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, created_at)
       VALUES ($1, 'MetricsProbe', 'tenant', $1, 1, '{}', now() - interval '120 seconds'),
              ($1, 'MetricsProbe', 'tenant', $1, 1, '{}', now())`,
      [t.rows[0]!.id],
    );
    await db.su.query(`SELECT auth.record_heartbeat('outbox_relay')`);
    ({ text } = await scrape());
    expect(sample(text, 'outbox_unpublished_events')).toBe(2);
    const lag = sample(text, 'outbox_lag_seconds')!;
    expect(lag).toBeGreaterThanOrEqual(119);
    expect(lag).toBeLessThan(180);
    const relay = sample(text, 'outbox_relay_last_success_timestamp_seconds')!;
    expect(Math.abs(relay - Date.now() / 1000)).toBeLessThan(30);
    await db.su.query(
      `UPDATE outbox_events SET published_at = now() WHERE event_type = 'MetricsProbe'`,
    );
  });

  it('keeps the backlog and heartbeats behind definer functions', async () => {
    const rt = await import('pg').then(
      ({ default: pg }) => new pg.Client({ connectionString: db.runtimeUrl }),
    );
    await rt.connect();
    try {
      // app_runtime outside any tenant context sees no outbox rows and cannot touch heartbeats.
      expect((await rt.query(`SELECT count(*)::int AS n FROM outbox_events`)).rows[0].n).toBe(0);
      await expect(rt.query(`SELECT * FROM auth.component_heartbeats`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        rt.query(`SELECT auth.record_heartbeat('not_a_component')`),
      ).rejects.toMatchObject({ code: '23514' });
      const r = await rt.query(`SELECT * FROM auth.operational_metrics()`);
      expect(Object.keys(r.rows[0]).sort()).toEqual([
        'observed_at',
        'outbox_oldest_unpublished_at',
        'outbox_unpublished',
        'relay_last_success_at',
        'scheduler_last_success_at',
      ]);
      // The definer marker does not leak out of the function.
      expect((await rt.query(`SELECT count(*)::int AS n FROM outbox_events`)).rows[0].n).toBe(0);
    } finally {
      await rt.end();
    }
  });

  it('records the reconciliation scheduler pass as its heartbeat', async () => {
    const { ReconciliationScheduler } =
      await import('../../apps/api/src/operations/reconciliation.scheduler.js');
    await api.app.get(ReconciliationScheduler).runOnce();
    const { text } = await scrape();
    const at = sample(text, 'reconciliation_scheduler_last_success_timestamp_seconds')!;
    expect(Math.abs(at - Date.now() / 1000)).toBeLessThan(30);
  });

  it('is served on the management port only, never on the public API port', async () => {
    await api.anon.get('/metrics').expect(404);
    await alice.get('/metrics').expect(404);
    const bare = createMgmtServer(api.deps.db);
    await new Promise<void>((r) => bare.listen(0, '127.0.0.1', r));
    try {
      const port = (bare.address() as AddressInfo).port;
      expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/metrics`, { method: 'POST' })).status).toBe(
        405,
      );
    } finally {
      await new Promise((r) => bare.close(r));
    }
  });
});
