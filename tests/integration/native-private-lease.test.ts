import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';

it('honors the server lease deadline, renewal refusal and extension, and redelivers saved stop reports after restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aicos-native-lease-'));
  const poolId = randomUUID(),
    tenantId = randomUUID(),
    token = 'aicos_pool_' + 'B'.repeat(43);
  const kinds = ['expired', 'refused', 'extended'] as const;
  const jobs = kinds.map((name) => ({ name, id: randomUUID(), lease: randomUUID() }));
  const pending = [...jobs],
    answers = new Set<string>(),
    renewed = new Set<string>(),
    calls = new Map<string, ServerResponse>();
  const first = new Map<string, unknown>(),
    retried = new Map<string, unknown>();
  let resumed = false;
  let unexpected = '';
  const api = createServer(async (req, res) => {
    try {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401).end();
        return;
      }
      if (req.url?.endsWith('/heartbeat')) {
        res.end(
          JSON.stringify({
            poolId,
            tenantId,
            taskQueue: 'pool-' + poolId,
            offlineAfterSeconds: 90,
          }),
        );
        return;
      }
      if (req.url?.endsWith('/lease')) {
        const j = pending.shift();
        if (!j) return;
        const span = j.name === 'expired' ? 1000 : j.name === 'extended' ? 25000 : 60000;
        const input = {
          tenantId,
          runId: randomUUID(),
          route: 'ollama:' + j.name,
          endpoint: null,
          tools: [],
          messages: [{ role: 'user', content: 'Wait for the lease.' }],
        };
        res.end(
          JSON.stringify({
            jobId: j.id,
            leaseId: j.lease,
            attempt: 1,
            kind: 'model_step',
            input,
            leaseExpiresAt: new Date(Date.now() + span).toISOString(),
          }),
        );
        return;
      }
      const j = jobs.find((j) => req.url?.includes('/' + j.id + '/'));
      if (!j) throw new Error('unknown job');
      const bytes: Buffer[] = [];
      for await (const chunk of req) bytes.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(bytes).toString('utf8'));
      if (body.leaseId !== j.lease) throw new Error('wrong lease');
      if (req.url?.endsWith('/renew')) {
        renewed.add(j.name);
        if (j.name === 'refused') {
          res.writeHead(409).end();
          return;
        }
        res.end(JSON.stringify({ leaseExpiresAt: new Date(Date.now() + 60000).toISOString() }));
        return;
      }
      if (req.url?.endsWith('/stopped')) {
        (resumed ? retried : first).set(j.name, body);
        res.writeHead(resumed ? 204 : 503).end();
        return;
      }
      if (req.url?.endsWith('/result')) {
        if (!body.result?.ok) throw new Error('provider did not complete');
        answers.add(j.name);
        res.writeHead(204).end();
        return;
      }
      throw new Error('unexpected ' + req.url);
    } catch (e) {
      unexpected = String(e);
      res.writeHead(500).end();
    }
  });
  const model = createServer(async (req, res) => {
    const bytes: Buffer[] = [];
    for await (const piece of req) bytes.push(Buffer.from(piece));
    const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
    calls.set(payload.model, res);
  });
  async function listen(server: typeof api) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('missing port');
    return 'http://127.0.0.1:' + a.port;
  }
  const apiUrl = await listen(api),
    ollama = await listen(model);
  function start() {
    const child = spawn(
      process.env.AICOS_PRIVATE_WORKER_BIN ?? path.resolve('target/debug/aicos-private-worker'),
      [],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          PRIVATE_POOL_STATE_DIR: dir,
          WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
          POOL_CONCURRENCY: '3',
          PRIVATE_POOL_TOKEN: token,
          // This fake control plane predates installation identity (ADR-0195): shared token.
          PRIVATE_POOL_IDENTITY: 'shared',
          AICOS_API_URL: apiUrl,
          OLLAMA_URL: ollama,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    const exited = once(child, 'exit');
    return { child, exited };
  }
  let proc = start();
  try {
    await expect
      .poll(() => first.get('expired'), { timeout: 7000 })
      .toMatchObject({ reason: 'lease_expired', mutations: [] });
    expect(calls.has('expired')).toBe(false);
    await expect
      .poll(() => first.get('refused'), { timeout: 30000 })
      .toMatchObject({ reason: 'renewal_refused', mutations: [] });
    expect(renewed).toContain('extended');
    // Finish after the original 25-second grant. The accepted renewal is what permits this answer.
    await new Promise((r) => setTimeout(r, 6000));
    calls
      .get('extended')
      ?.end(
        JSON.stringify({
          model: 'extended',
          done: true,
          message: { role: 'assistant', content: 'Renewed.' },
          prompt_eval_count: 1,
          eval_count: 1,
        }),
      );
    await expect.poll(() => answers.has('extended'), { timeout: 5000 }).toBe(true);
    expect(answers.size).toBe(1);
    expect(unexpected).toBe('');
    expect((await readdir(dir)).filter((s) => s.endsWith('.json'))).toHaveLength(2);
    proc.child.kill('SIGTERM');
    await proc.exited;
    resumed = true;
    proc = start();
    await expect.poll(() => retried.size, { timeout: 7000 }).toBe(2);
    expect(retried).toEqual(first);
    await expect
      .poll(async () => (await readdir(dir)).filter((s) => s.endsWith('.json')))
      .toHaveLength(0);
  } finally {
    proc.child.kill('SIGTERM');
    await proc.exited.catch(() => {});
    for (const s of [api, model]) {
      s.closeAllConnections();
      await new Promise<void>((r) => s.close(() => r()));
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
