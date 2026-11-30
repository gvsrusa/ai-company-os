import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createPoolClient } from './pool-client.js';
import type { PoolActivities } from './pool.js';
import { trackMutations } from './lease-mutations.js';
import { createStopReportStore } from './stop-report-store.js';

/**
 * ADR-0167: a private worker's stop report survives a restart. A local control-plane stand-in
 * (only the HTTP shape of the job protocol) refuses the lease renewal, so the worker stops the
 * attempt and reports it; the report is on disk before its first delivery, survives the worker
 * being stopped while partitioned, and is delivered by the next worker process of the same pool.
 */
let server: Server | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await new Promise((r) => (server ? server.close(r) : r(undefined)));
  server = undefined;
});
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const stateDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'aicos-stop-'));
  dirs.push(d);
  return join(d, 'stop-reports');
};
const files = (d: string) => readdirSync(d).filter((n) => n.endsWith('.json'));
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

const POOL = randomUUID();
const silent = pino({ level: 'silent' });

async function standIn() {
  const st = {
    job: { jobId: randomUUID(), leaseId: randomUUID() },
    leased: 0,
    /** How /stopped is answered: recorded, 503 (partition), recorded then the answer lost, 404. */
    stopMode: 'ok' as 'ok' | 'unavailable' | 'lost_ack' | 'gone',
    stopPosts: [] as { body: Record<string, unknown>; onDisk: string[] }[],
    recorded: [] as Record<string, unknown>[],
    auth: [] as string[],
    dir: '',
  };
  const handler = (req: IncomingMessage, res: ServerResponse, body: string) => {
    const path = req.url ?? '';
    st.auth.push(req.headers.authorization ?? '');
    if (path === '/v1/worker-pools/jobs/lease') {
      st.leased += 1;
      if (st.leased > 1) return void setTimeout(() => res.writeHead(204).end(), 200);
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(
        JSON.stringify({
          ...st.job,
          kind: 'publish',
          input: { secret: 'job-input-never-persisted' },
          attempt: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
    }
    if (path.endsWith('/renew')) return void res.writeHead(409).end();
    if (path.endsWith('/stopped')) {
      const b = JSON.parse(body) as Record<string, unknown>;
      st.stopPosts.push({ body: b, onDisk: st.dir ? files(st.dir) : [] });
      if (st.stopMode === 'unavailable') return void res.writeHead(503).end();
      if (st.stopMode === 'gone') return void res.writeHead(404).end();
      // The platform keeps the first report per attempt (ADR-0162).
      const outcome = st.recorded.length ? 'duplicate' : 'recorded';
      if (outcome === 'recorded') st.recorded.push(b);
      if (st.stopMode === 'lost_ack') return void req.socket.destroy();
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ outcome }));
    }
    res.writeHead(204).end();
  };
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => handler(req, res, body));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { st, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function worker(url: string, dir: string, opts: { poolId?: string } = {}) {
  const activities = {
    poolPublish: async (_raw: unknown, signal: AbortSignal) => {
      // A provider write sent and acknowledged before the claim is lost.
      trackMutations(signal, [
        { method: 'commitToNewBranch', acknowledged: true },
        { method: 'openPullRequest', acknowledged: false },
      ]);
      await new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
    },
  } as unknown as PoolActivities;
  const client = createPoolClient({
    apiUrl: url,
    token: 'aicos_pool_secret-token-never-persisted',
    version: 'test/1',
    activities,
    log: silent,
    concurrency: 1,
    waitSeconds: 1,
    renewEveryMs: 100,
    stopReportRetryMs: 60_000,
    stopReports: createStopReportStore({
      dir,
      platform: url,
      poolId: opts.poolId ?? POOL,
      log: silent,
    }),
  });
  return { client, running: client.run() };
}

describe('persisted stop reports (ADR-0167)', () => {
  it('persisted before the first delivery; a worker stopped while partitioned leaves it; the next start delivers it once', async () => {
    const { st, url } = await standIn();
    const dir = stateDir();
    st.dir = dir;
    st.stopMode = 'unavailable';
    const w1 = worker(url, dir);
    await until(() => st.stopPosts.length === 1);
    // On disk when the first delivery was sent.
    expect(st.stopPosts[0]!.onDisk).toHaveLength(1);
    w1.client.stop();
    await w1.running;
    const [name] = files(dir);
    const raw = readFileSync(join(dir, name!), 'utf8');
    const entry = JSON.parse(raw) as Record<string, unknown>;
    expect(entry).toEqual({
      v: 1,
      platform: new URL(url).origin,
      poolId: POOL,
      jobId: st.job.jobId,
      attempt: 1,
      createdAt: expect.any(String),
      expiresAt: expect.any(String),
      body: {
        leaseId: st.job.leaseId,
        reason: 'renewal_refused',
        confirmedLeaseExpiresAt: expect.any(String),
        mutations: [
          { method: 'commitToNewBranch', acknowledged: true },
          { method: 'openPullRequest', acknowledged: false },
        ],
        version: 'test/1',
      },
    });
    expect(Date.parse(entry.expiresAt as string) - Date.parse(entry.createdAt as string)).toBe(
      3_600_000,
    );
    // No credential or job input is kept; the directory and file are private.
    expect(raw).not.toContain('secret');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, name!)).mode & 0o777).toBe(0o600);

    // The next process of the same pool, reconnected: one delivery, then the entry is gone.
    st.stopMode = 'ok';
    const w2 = worker(url, dir);
    await until(() => st.recorded.length === 1 && files(dir).length === 0);
    expect(st.recorded[0]).toEqual(st.stopPosts[0]!.body);
    expect(st.stopPosts).toHaveLength(2);
    w2.client.stop();
    await w2.running;
  });

  it('a lost acknowledgement: the restarted worker repeats it, the platform keeps the first, the entry is dropped', async () => {
    const { st, url } = await standIn();
    const dir = stateDir();
    st.stopMode = 'lost_ack';
    const w1 = worker(url, dir);
    await until(() => st.stopPosts.length === 1);
    w1.client.stop();
    await w1.running;
    expect(st.recorded).toHaveLength(1);
    expect(files(dir)).toHaveLength(1);
    st.stopMode = 'ok';
    const w2 = worker(url, dir);
    await until(() => st.stopPosts.length === 2 && files(dir).length === 0);
    expect(st.recorded).toHaveLength(1);
    w2.client.stop();
    await w2.running;
  });

  it('recovers an entry written in the original Node format and uses its filename on the next save', async () => {
    const dir = stateDir();
    const platform = 'https://worker.example.test';
    const store = createStopReportStore({ dir, platform, poolId: POOL, log: silent });
    await store.pending();
    const jobId = randomUUID().toUpperCase();
    const key = createHash('sha1').update([platform, POOL, jobId, '2'].join('\n')).digest('hex');
    const name = `stop-${key}.json`;
    const legacy = {
      v: 1,
      platform,
      poolId: POOL,
      jobId,
      attempt: 2,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      body: {
        leaseId: randomUUID(),
        reason: 'renewal_refused' as const,
        confirmedLeaseExpiresAt: '2026-01-01T12:00:00.100-06:00',
        mutations: [],
      },
    };
    writeFileSync(join(dir, name), JSON.stringify(legacy), { mode: 0o600 });
    expect(await store.pending()).toEqual([legacy]);
    await store.remove(jobId, 2);
    expect(files(dir)).toEqual([]);
    const saved = await store.save({ jobId, attempt: 2, body: legacy.body, ttlMs: 3600000 });
    expect(saved).toBeTruthy();
    expect(files(dir)).toEqual([name]);
    expect(JSON.parse(readFileSync(join(dir, name), 'utf8'))).toEqual(saved);
  });

  it('a definitive refusal drops the entry', async () => {
    const { st, url } = await standIn();
    const dir = stateDir();
    st.stopMode = 'gone';
    const w1 = worker(url, dir);
    await until(() => st.stopPosts.length === 1);
    await until(() => files(dir).length === 0);
    w1.client.stop();
    await w1.running;
  });

  it('on startup: corrupt and expired entries are removed, another pool’s or platform’s are left alone and not sent', async () => {
    const { st, url } = await standIn();
    st.leased = 1; // no job to lease: only the resumed reports
    const dir = stateDir();
    const body = {
      leaseId: randomUUID(),
      reason: 'lease_expired' as const,
      confirmedLeaseExpiresAt: null,
      mutations: [],
    };
    const mine = createStopReportStore({ dir, platform: url, poolId: POOL, log: silent });
    let clock = Date.now() - 2 * 3_600_000;
    const old = createStopReportStore({
      dir,
      platform: url,
      poolId: POOL,
      log: silent,
      now: () => clock,
    });
    // Expired: stopped two hours ago with the one-hour retention.
    expect(
      await old.save({ jobId: randomUUID(), attempt: 1, body, ttlMs: 3_600_000 }),
    ).not.toBeNull();
    clock = Date.now();
    // Another pool on the same host, and this pool on another platform.
    const other = createStopReportStore({ dir, platform: url, poolId: randomUUID(), log: silent });
    const elsewhere = createStopReportStore({
      dir,
      platform: 'https://other.example.test',
      poolId: POOL,
      log: silent,
    });
    await other.save({ jobId: randomUUID(), attempt: 1, body, ttlMs: 3_600_000 });
    await elsewhere.save({ jobId: randomUUID(), attempt: 2, body, ttlMs: 3_600_000 });
    // Corrupt: unparseable, and a valid entry moved under another attempt's name.
    const kept = await mine.save({ jobId: randomUUID(), attempt: 1, body, ttlMs: 3_600_000 });
    expect(kept).not.toBeNull();
    const names = new Set(files(dir));
    writeFileSync(join(dir, `stop-${'0'.repeat(40)}.json`), '{"v":1,');
    const [some] = [...names];
    writeFileSync(join(dir, `stop-${'1'.repeat(40)}.json`), readFileSync(join(dir, some!)));
    expect(files(dir)).toHaveLength(6);

    const pending = await mine.pending();
    expect(pending.map((p) => p.jobId)).toEqual([kept!.jobId]);
    // Expired and corrupt removed; the other pool's and platform's kept.
    expect(files(dir)).toHaveLength(3);

    const w = worker(url, dir);
    await until(() => st.recorded.length === 1);
    await until(() => files(dir).length === 2);
    expect(st.stopPosts.map((p) => p.body.leaseId)).toEqual([body.leaseId]);
    const left = (await other.pending()).length + (await elsewhere.pending()).length;
    expect(left).toBe(2);
    w.client.stop();
    await w.running;
  });
});
