import { createServer, type Server } from 'node:http';
import { sql, type Kysely } from 'kysely';
import { poolStats, type DB } from '@aicos/database';
import { renderGauges, type HttpMetrics, type OperationalSample } from './metrics.js';

export interface MgmtOptions {
  /** Readiness and metrics database probes give up after this long. */
  timeoutMs?: number;
  /** The API's request metrics; without it `/metrics` is not served. */
  metrics?: HttpMetrics;
}

/**
 * Management listener on a separate port that is not published outside the host/cluster
 * network (SAD §8.1 "internal/restricted"). Exposes readiness without any detail and, when given
 * the API's request metrics, `GET /metrics` in the Prometheus text format (NFR-008, ADR-0043).
 * Metrics are never served on the public API port.
 */
export function createMgmtServer(db: Kysely<DB>, opts: MgmtOptions | number = {}): Server {
  const { timeoutMs = 2000, metrics } = typeof opts === 'number' ? { timeoutMs: opts } : opts;
  const withTimeout = <T>(p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), timeoutMs).unref(),
      ),
    ]);
  return createServer((req, res) => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return reply(405, { status: 'method_not_allowed' });
    if (req.url === '/health/live') return reply(200, { status: 'ok' });
    if (req.url === '/metrics' && metrics) {
      const scrape = (ops: OperationalSample | null) => {
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(metrics.render() + renderGauges(poolStats(db), ops));
      };
      void withTimeout(operational(db)).then(
        (ops) => scrape(ops),
        () => scrape(null),
      );
      return;
    }
    if (req.url !== '/health/ready') return reply(404, { status: 'not_found' });
    withTimeout(sql`SELECT 1`.execute(db)).then(
      () => reply(200, { status: 'ready' }),
      () => reply(503, { status: 'not_ready' }),
    );
  });
}

async function operational(db: Kysely<DB>): Promise<OperationalSample> {
  const r = await sql<{
    outbox_unpublished: string;
    outbox_oldest_unpublished_at: Date | null;
    relay_last_success_at: Date | null;
    scheduler_last_success_at: Date | null;
    observed_at: Date;
  }>`SELECT * FROM auth.operational_metrics()`.execute(db);
  const row = r.rows[0];
  if (!row) throw new Error('auth.operational_metrics() returned no row');
  return {
    outboxUnpublished: Number(row.outbox_unpublished),
    outboxOldestUnpublishedAt: row.outbox_oldest_unpublished_at,
    relayLastSuccessAt: row.relay_last_success_at,
    schedulerLastSuccessAt: row.scheduler_last_success_at,
    observedAt: row.observed_at,
  };
}
