import { createServer, type Server } from 'node:http';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@aicos/database';

/**
 * Management listener on a separate port that is not published outside the host/cluster
 * network (SAD §8.1 "internal/restricted"). Exposes readiness without any detail.
 */
export function createMgmtServer(db: Kysely<DB>, timeoutMs = 2000): Server {
  return createServer((req, res) => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return reply(405, { status: 'method_not_allowed' });
    if (req.url === '/health/live') return reply(200, { status: 'ok' });
    if (req.url !== '/health/ready') return reply(404, { status: 'not_found' });
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), timeoutMs).unref(),
    );
    Promise.race([sql`SELECT 1`.execute(db), timeout]).then(
      () => reply(200, { status: 'ready' }),
      () => reply(503, { status: 'not_ready' }),
    );
  });
}
