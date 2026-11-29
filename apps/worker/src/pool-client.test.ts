import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { createPoolClient, POOL_MAX_RESPONSE_BYTES, readCapped } from './pool-client.js';
import type { PoolActivities } from './pool.js';
import { manualClock } from './test-clock.js';
import { trackMutations } from './lease-mutations.js';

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

describe('pool client lease deadline (ADR-0155, controlled clock)', () => {
  const SERVER = Date.parse('2026-11-29T10:00:00.000Z');
  type Mode = 'ok' | 'drop' | 'hold' | 'invalid' | 'refuse';

  /**
   * A control-plane stand-in whose answers carry its own Date header (server time = SERVER plus
   * the controlled clock), so every granted span is exact: 10 s per lease or renewal. The step
   * ignores its signal unless told otherwise, so the client itself must abandon it.
   */
  async function harness(
    opts: {
      grantMs?: number;
      honorSignal?: boolean;
      mutations?: { method: string; acknowledged: boolean }[];
    } = {},
  ) {
    const clock = manualClock(0);
    const grant = opts.grantMs ?? 10_000;
    const serverNow = () => SERVER + clock.now();
    const st = {
      mode: 'ok' as Mode,
      renewals: 0,
      answers: [] as string[],
      held: [] as ServerResponse[],
      leased: 0,
      /** ADR-0162: stop reports received, and how the stand-in answers them. */
      stops: [] as Record<string, unknown>[],
      stopPosts: 0,
      stopMode: 'ok' as 'ok' | 'drop' | 'gone',
      leaseExpiresAt: '',
    };
    const answerRenewal = (res: ServerResponse, body: unknown) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        date: new Date(serverNow()).toUTCString(),
      });
      res.end(JSON.stringify(body));
    };
    const url = await serve((req, res, body) => {
      const path = req.url ?? '';
      if (path === '/v1/worker-pools/jobs/lease') {
        st.leased += 1;
        if (st.leased > 1) {
          setTimeout(() => res.writeHead(204).end(), 100);
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          date: new Date(serverNow()).toUTCString(),
        });
        st.leaseExpiresAt = new Date(serverNow() + grant).toISOString();
        res.end(
          JSON.stringify({
            jobId: randomUUID(),
            leaseId: randomUUID(),
            kind: 'model_step',
            input: {},
            attempt: 1,
            leaseExpiresAt: st.leaseExpiresAt,
          }),
        );
        return;
      }
      if (path.endsWith('/stopped')) {
        st.stopPosts += 1;
        if (st.stopMode === 'drop') return void req.socket.destroy();
        if (st.stopMode === 'gone') return void res.writeHead(404).end();
        st.stops.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ outcome: 'recorded' }));
        return;
      }
      if (path.endsWith('/renew')) {
        st.renewals += 1;
        if (st.mode === 'drop') return void req.socket.destroy();
        if (st.mode === 'hold') return void st.held.push(res);
        if (st.mode === 'refuse') return void res.writeHead(409).end();
        if (st.mode === 'invalid') return answerRenewal(res, { leaseExpiresAt: 'tomorrow' });
        st.leaseExpiresAt = new Date(serverNow() + grant).toISOString();
        return answerRenewal(res, { leaseExpiresAt: st.leaseExpiresAt });
      }
      st.answers.push(path.replace(/^.*\//, ''));
      res.writeHead(204).end();
    });
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));
    let started!: (s: AbortSignal) => void;
    const step = new Promise<AbortSignal>((r) => (started = r));
    const activities = {
      poolModelCall: async (_raw: unknown, signal: AbortSignal) => {
        if (opts.mutations) trackMutations(signal, opts.mutations);
        started(signal);
        await (opts.honorSignal
          ? Promise.race([
              finished,
              new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason))),
            ])
          : finished);
        return { ok: true };
      },
    } as unknown as PoolActivities;
    const logs: string[] = [];
    const client = createPoolClient({
      apiUrl: url,
      token: 'pool-token',
      version: 'test/1',
      activities,
      log: pino({ level: 'info' }, { write: (l: string) => void logs.push(l) }),
      concurrency: 1,
      waitSeconds: 1,
      renewEveryMs: 3_000,
      stopReportRetryMs: 5_000,
      clock,
    });
    const running = client.run();
    /** Advances the clock, then lets the HTTP exchanges it started settle. */
    const tick = async (ms: number) => {
      clock.advance(ms);
      await settle();
    };
    const said = (msg: string) => logs.some((l) => l.includes(msg));
    const end = async () => {
      client.stop();
      return running;
    };
    return { clock, st, step, finish, client, running, tick, said, end, logs, answerRenewal };
  }
  /** Real time for local HTTP round trips (the lease clock does not move meanwhile). */
  const settle = () => new Promise((r) => setTimeout(r, 120));

  it('successful renewals keep the job alive past its first deadline; it answers', async () => {
    const h = await harness();
    const signal = await h.step;
    // First deadline: 10 s - 2 s margin = 8 s. Renewals at 3, 6, 9 s each grant 10 s more.
    await h.tick(3_000);
    await h.tick(3_000);
    await h.tick(3_000);
    expect(h.st.renewals).toBe(3);
    expect(signal.aborted).toBe(false);
    h.finish();
    await settle();
    expect(h.st.answers).toEqual(['result']);
    await h.end();
  });

  it('lost renewal responses: the job stops at the last confirmed deadline and never answers', async () => {
    const h = await harness();
    const signal = await h.step;
    h.st.mode = 'drop';
    await h.tick(3_000);
    await h.tick(3_000);
    expect(signal.aborted).toBe(false);
    expect(h.said('lease renewal failed; will retry')).toBe(true);
    await h.tick(1_999); // 7.999 s
    expect(signal.aborted).toBe(false);
    await h.tick(1); // 8 s
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe('LeaseExpired');
    expect(h.said('lease reached its last confirmed deadline')).toBe(true);
    // The step finishing afterwards changes nothing: no answer under the lost claim, and no
    // further renewal is attempted.
    const renewals = h.st.renewals;
    h.finish();
    await h.tick(30_000);
    expect(h.st.answers).toEqual([]);
    expect(h.st.renewals).toBe(renewals);
    await h.end();
  });

  it('a renewal that succeeds on the platform but is answered after expiry never revives the claim', async () => {
    const h = await harness();
    const signal = await h.step;
    h.st.mode = 'hold';
    await h.tick(3_000); // renewal in flight, held by the network
    await h.tick(5_000); // 8 s: expired
    expect(signal.aborted).toBe(true);
    // The platform's (late) success arrives now, granting another 10 s.
    for (const res of h.st.held.splice(0))
      h.answerRenewal(res, { leaseExpiresAt: new Date(SERVER + 3_000 + 10_000).toISOString() });
    await settle();
    expect(h.said('answered after the deadline; the claim stays lost')).toBe(true);
    h.finish();
    await settle();
    expect(h.st.answers).toEqual([]);
    await h.end();
  });

  it('an invalid renewal answer leaves the deadline unchanged', async () => {
    const h = await harness();
    const signal = await h.step;
    h.st.mode = 'invalid';
    await h.tick(3_000);
    await h.tick(3_000);
    expect(h.said('lease renewal answer is invalid')).toBe(true);
    await h.tick(2_000);
    expect(signal.aborted).toBe(true);
    h.finish();
    await settle();
    expect(h.st.answers).toEqual([]);
    await h.end();
  });

  it('a refused renewal (409) ends the claim at once', async () => {
    const h = await harness({ honorSignal: true });
    const signal = await h.step;
    h.st.mode = 'refuse';
    await h.tick(3_000);
    expect(signal.aborted).toBe(true);
    expect(h.st.answers).toEqual([]);
    await h.end();
  });

  it('a lease granting less than the safety margin starts nothing', async () => {
    const h = await harness({ grantMs: 1_500 });
    let started = false;
    void h.step.then(() => (started = true));
    await settle();
    expect(started).toBe(false);
    expect(h.said('lease reached its last confirmed deadline')).toBe(true);
    expect(h.st.answers).toEqual([]);
    expect(h.st.renewals).toBe(0);
    await h.end();
  });

  it('process drain: the lease deadline still applies; a drain longer than the lease does not extend it', async () => {
    const h = await harness();
    const signal = await h.step;
    h.st.mode = 'drop';
    h.client.stop(60_000);
    await h.tick(8_000);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error).name).toBe('LeaseExpired');
    expect(await h.running).toBe('stopped');
    h.finish();
    await settle();
    expect(h.st.answers).toEqual([]);
  });

  it('process drain with a live lease: the job finishes within the drain and answers', async () => {
    const h = await harness();
    const signal = await h.step;
    h.client.stop(60_000);
    await h.tick(3_000);
    await h.tick(6_000); // 9 s, past the first deadline: renewals kept it
    expect(signal.aborted).toBe(false);
    h.finish();
    expect(await h.running).toBe('stopped');
    expect(h.st.answers).toEqual(['result']);
  });

  // ------------------------------------------------------------ ADR-0162: stop reports
  it('a lost renewal answer: the stop report names the last expiry the worker confirmed, not the one the platform granted', async () => {
    const h = await harness();
    await h.step;
    await h.tick(3_000); // renewal 1 answered: confirmed until 13 s (server time)
    const confirmed = h.st.leaseExpiresAt;
    h.st.mode = 'drop';
    await h.tick(3_000); // renewal 2 lost in transit
    await h.tick(5_000); // 11 s: past the confirmed deadline (13 s - 2 s margin)
    expect(h.said('lease reached its last confirmed deadline')).toBe(true);
    await settle();
    expect(h.st.stops).toEqual([
      {
        leaseId: expect.any(String),
        reason: 'lease_expired',
        confirmedLeaseExpiresAt: confirmed,
        mutations: [],
        version: 'test/1',
      },
    ]);
    // Reported once; a job finishing afterwards changes nothing.
    h.finish();
    await h.tick(60_000);
    expect(h.st.stops).toHaveLength(1);
    expect(h.st.answers).toEqual([]);
    await h.end();
  });

  it('partitioned: the stop report is retried and delivered once the worker reconnects', async () => {
    const h = await harness({
      mutations: [
        { method: 'commitToNewBranch', acknowledged: true },
        { method: 'openPullRequest', acknowledged: false },
        { method: 'listBranchPullRequests', acknowledged: true },
      ],
    });
    await h.step;
    h.st.mode = 'drop';
    h.st.stopMode = 'drop';
    await h.tick(8_000);
    await settle();
    expect(h.st.stopPosts).toBe(1);
    expect(h.st.stops).toEqual([]);
    await h.tick(5_000); // retry 1, still partitioned
    expect(h.st.stopPosts).toBe(2);
    h.st.stopMode = 'ok';
    await h.tick(10_000); // retry 2 (doubled delay): delivered
    expect(h.st.stops).toHaveLength(1);
    expect(h.st.stops[0]).toMatchObject({
      reason: 'lease_expired',
      // Only provider writes, with each acknowledgement as the worker saw it.
      mutations: [
        { method: 'commitToNewBranch', acknowledged: true },
        { method: 'openPullRequest', acknowledged: false },
      ],
    });
    await h.tick(120_000);
    expect(h.st.stopPosts).toBe(3); // nothing after it was recorded
    expect(h.said('stop report delivered')).toBe(true);
    h.finish();
    await h.end();
  });

  it('a refused renewal is reported as such; a refused report (404) is not retried', async () => {
    const h = await harness({ honorSignal: true });
    await h.step;
    h.st.mode = 'refuse';
    h.st.stopMode = 'gone';
    await h.tick(3_000);
    await settle();
    expect(h.st.stopPosts).toBe(1);
    await h.tick(120_000);
    expect(h.st.stopPosts).toBe(1);
    expect(h.said('stop report refused; not retried')).toBe(true);
    await h.end();
  });

  it('an answered job sends no stop report', async () => {
    const h = await harness();
    await h.step;
    await h.tick(3_000);
    h.finish();
    await settle();
    expect(h.st.answers).toEqual(['result']);
    await h.tick(60_000);
    expect(h.st.stopPosts).toBe(0);
    await h.end();
  });
});
