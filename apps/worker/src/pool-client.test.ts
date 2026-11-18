import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { createPoolClient, POOL_MAX_RESPONSE_BYTES, readCapped } from './pool-client.js';
import type { PoolActivities } from './pool.js';

/** A local control-plane stand-in: only the HTTP shape of the job protocol, no platform logic. */
let server: Server | undefined;
async function serve(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
});

describe('readCapped (pool client response cap)', () => {
  it('refuses a declared or streamed body above the cap; reads one below it', async () => {
    const url = await serve((req, res) => {
      if (req.url === '/declared') {
        res.writeHead(200, { 'content-length': String(POOL_MAX_RESPONSE_BYTES + 1) });
        res.end('x'.repeat(POOL_MAX_RESPONSE_BYTES + 1));
      } else if (req.url === '/streamed') {
        res.writeHead(200); // chunked: no Content-Length
        const chunk = 'y'.repeat(64 * 1024);
        for (let i = 0; i < 40; i++) res.write(chunk);
        res.end();
      } else res.end('{"ok":true}');
    });
    await expect(readCapped(await fetch(`${url}/declared`))).rejects.toThrow(/exceeds/);
    await expect(readCapped(await fetch(`${url}/streamed`))).rejects.toThrow(/exceeds/);
    expect(await readCapped(await fetch(`${url}/small`))).toBe('{"ok":true}');
  });
});

describe('pool client stop (SIGTERM drain)', () => {
  const job = () => ({
    jobId: randomUUID(),
    leaseId: randomUUID(),
    kind: 'model_step',
    input: {},
    attempt: 1,
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  async function scenario(workMs: number, drainMs: number) {
    const answers: string[] = [];
    let leased = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    const url = await serve((req, res, _body) => {
      if (req.url === '/v1/worker-pools/jobs/lease') {
        leased += 1;
        if (leased > 1) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(job()));
        return;
      }
      answers.push(req.url ?? '');
      res.writeHead(204).end();
    });
    const activities = {
      poolModelCall: async () => {
        markStarted();
        await new Promise((r) => setTimeout(r, workMs));
        return { ok: true };
      },
    } as unknown as PoolActivities;
    const client = createPoolClient({
      apiUrl: url,
      token: 'pool-token',
      version: 'test/1',
      activities,
      log: pino({ level: 'silent' }),
      concurrency: 1,
      waitSeconds: 1,
    });
    const running = client.run();
    await started;
    client.stop(drainMs);
    expect(client.stopped).toBe(true);
    expect(await running).toBe('stopped');
    return { answers, leased };
  }

  it('lets an in-flight job finish and answer within the drain, and leases nothing new', async () => {
    const { answers, leased } = await scenario(200, 3000);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatch(/\/result$/);
    expect(leased).toBe(1);
  });

  it('abandons a job that outlives the drain without answering', async () => {
    const { answers } = await scenario(1500, 100);
    expect(answers).toEqual([]);
  });

  it('stopping wakes a loop sleeping in its error back-off at once', async () => {
    let calls = 0;
    const url = await serve((_req, res) => {
      calls += 1;
      res.writeHead(500).end();
    });
    const client = createPoolClient({
      apiUrl: url,
      token: 'pool-token',
      version: 'test/1',
      activities: {} as PoolActivities,
      log: pino({ level: 'silent' }),
      concurrency: 1,
      waitSeconds: 1,
    });
    const running = client.run();
    while (calls === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50)); // now in the 1 s back-off
    const t = Date.now();
    client.stop(5000);
    expect(await running).toBe('stopped');
    expect(Date.now() - t).toBeLessThan(500);
  });
});
