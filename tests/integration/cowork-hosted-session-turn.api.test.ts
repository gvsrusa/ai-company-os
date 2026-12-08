import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@aicos/agent-runtime';
import {
  Connection,
  CoworkSessionCreated,
  DraftQueue,
  ExecutionPolicy,
  QueuedDraftResult,
  TurnDecisions,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { readyTask, startTurn } from '../support/session-usage.js';
import { turnPath } from '../support/command-decisions.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Batch 7 hosted runtime wiring of Cowork 14e (ADR-0243) and 14d (ADR-0242), end to end from the
 * normal session composer: real PostgreSQL (RLS as app_runtime, the worker as aicos_worker),
 * Keycloak tokens, Temporal, the Rust API and the Rust workflow worker with a scripted model. The
 * worker reaches the API's run routes with its own signed envelope (CREDENTIAL_BROKER_URL). The
 * superuser only marks tasks ready and reads rows to count effects.
 *
 * Each scenario is chosen by its task title, so one scripted model serves every run.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let worker: TestWorker | undefined;
let agent: string;
let sid: string;
let ops: { server: Server; url: string; seen: number };
const queue = `hosted-session-${randomUUID()}`;
const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];

/** What each run's model saw at each step, by task title. */
const seen = new Map<string, ChatMessage[][]>();
const NOTE = 'Use last month only, please.';
const LATE = 'Also include the weekend.';
const title = (messages: ChatMessage[]) =>
  ['ask-answer', 'ask-decline', 'allow', 'deny', 'revoke', 'interject', 'late', 'successor'].find(
    (t) => JSON.stringify(messages.slice(0, 2)).includes(`scenario ${t}.`),
  ) ?? 'other';
const writeCall = () =>
  call('http__ops', {
    method: 'POST',
    path: '/orders',
    body: { sku: 'A-1', apiKey: 'sk-live-secret' },
    reason: 'Place the order the person asked for.',
  });

const model = new ScriptedModel((_step, messages) => {
  const t = title(messages);
  seen.set(t, [...(seen.get(t) ?? []), messages.map((m) => ({ ...m }))]);
  const last = messages[messages.length - 1]!;
  const steps = seen.get(t)!.length;
  if (last.role === 'tool') return { content: `Tool said: ${String(last.content)}` };
  switch (t) {
    case 'ask-answer':
    case 'ask-decline':
      return {
        toolCalls: [
          call('ask_person', {
            prompt: 'Which market first?',
            options: ['Europe', 'United States'],
          }),
        ],
      };
    case 'allow':
    case 'deny':
    case 'revoke':
      return { toolCalls: [writeCall()] };
    case 'interject':
      // First step: a slow tool call, during which the person interjects; second: the note.
      if (steps === 1) return { delayMs: 6000, toolCalls: [call('task_details', {})] };
      return {
        content: messages.some((m) => String(m.content).includes(NOTE))
          ? 'Saw the note.'
          : 'No note.',
      };
    case 'late':
      return { delayMs: 6000, content: 'Done without any note.' };
    default:
      return {
        content: messages.some((m) => String(m.content).includes(LATE)) ? 'Leaked!' : 'Clean.',
      };
  }
});

const startWorker = async () =>
  (worker = await startTestWorker(db, queue, () => model, {
    workerEnv: { CREDENTIAL_BROKER_URL: api.server },
  }));
const stopWorker = async () => {
  await worker?.stop();
  worker = undefined;
};
const finished = (run: string) =>
  waitForRun(w.alice, w.tenant, run, (x) => x.state !== 'queued' && x.state !== 'running', 120_000);
async function turnFor(name: string) {
  const task = await readyTask(w, db, w.p.analyticsProject, `scenario ${name}.`);
  return startTurn(w.alice, w.h, sid, task, agent);
}
async function decisions(t: { turn: string }) {
  return TurnDecisions.parse(
    (await w.alice.get(`${turnPath(sid, t.turn)}/decisions`, w.h).expect(200)).body,
  );
}
async function until<T>(read: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}
const pendingQuestion = (t: { turn: string }) =>
  until(async () => (await decisions(t)).questions.find((x) => x.status === 'pending'));
const pendingInvocation = (t: { turn: string }) =>
  until(async () => (await decisions(t)).invocations.find((x) => x.status === 'pending'));
const decide = (t: { turn: string }, id: string, digest: string, decision: 'allow' | 'deny') =>
  w.alice.post(
    `${turnPath(sid, t.turn)}/invocations/${id}/decision`,
    { clientDecisionId: randomUUID(), requestDigest: digest, decision },
    w.h,
  );
const count = async (sql: string, run: string) =>
  Number((await q<{ n: string }>(sql, [run]))[0]!.n);
const approvals = (run: string) =>
  count(`SELECT count(*) n FROM approval_requests WHERE run_id = $1`, run);
const uses = (run: string) =>
  count(`SELECT count(*) n FROM cowork_turn_invocation_uses WHERE run_id = $1`, run);
const requests = (run: string) =>
  count(`SELECT count(*) n FROM cowork_turn_decision_requests WHERE run_id = $1`, run);
const outputOf = async (run: string) =>
  ((await w.alice.get(`/v1/agent-runs/${run}`, w.h).expect(200)).body.output ?? '') as string;

async function setPolicy(tools: string[]) {
  const cur = ExecutionPolicy.parse(
    (await w.alice.get(`/v1/companies/${w.p.company}/execution-policy`, w.h).expect(200)).body,
  );
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/execution-policy`,
      {
        allowedTools: tools,
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 300,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...w.h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  const server = createServer((_req, res) => {
    ops.seen += 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  ops = { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen: 0 };
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: queue,
    env: { ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' },
  });
  w = await folderWorld(api, 'hosted-session');
  const conn = Connection.parse(
    (
      await w.alice
        .post(
          `/v1/companies/${w.p.company}/connections`,
          {
            provider: 'http',
            alias: 'ops',
            displayName: 'Orders',
            config: { baseUrl: `${ops.url}/api`, allowedPaths: ['/orders'] },
            allowPrivateNetwork: true,
          },
          w.h,
        )
        .expect(201)
    ).body,
  );
  const verified = await w.alice.post(`/v1/connections/${conn.id}/verify`, {}, w.h);
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  await setPolicy(['task_details', 'http:ops']);
  agent = (
    await w.alice
      .post(
        `/v1/companies/${w.p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Engineer',
          instructions: 'Work.',
          allowedTools: ['task_details', 'http:ops'],
          modelRoutes: ['test:scripted'],
        },
        w.h,
      )
      .expect(201)
  ).body.id as string;
  sid = CoworkSessionCreated.parse(
    (
      await w.alice
        .post(
          `/v1/projects/${w.p.analyticsProject}/cowork-sessions`,
          { title: 'Launch', clientSessionId: randomUUID() },
          w.h,
        )
        .expect(201)
    ).body,
  ).session.id;
  await startWorker();
}, 300_000);

afterAll(async () => {
  await stopWorker();
  await api?.close();
  await db?.drop();
  ops?.server.close();
});

describe('hosted 14e: structured questions', () => {
  it('asks, survives a worker restart while waiting, and resumes only its own turn', async () => {
    const t = await turnFor('ask-answer');
    const asked = await pendingQuestion(t);
    expect(asked).toMatchObject({ prompt: 'Which market first?', mode: 'single' });
    expect(asked.options.map((o) => o.label)).toEqual(['Europe', 'United States']);
    // Restart while waiting: the wait is a durable timer loop, not process memory.
    await stopWorker();
    const r = await w.alice.post(
      `${turnPath(sid, t.turn)}/questions/${asked.id}/answer`,
      { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest, optionIds: ['o1'] },
      w.h,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await startWorker();
    const run = await finished(t.run);
    expect(run.state).toBe('succeeded');
    expect(await outputOf(t.run)).toContain('The person chose: Europe');
    // Replay after the restart asked nothing twice: one request, one resolution.
    expect(await requests(t.run)).toBe(1);
    const e = await events(w.alice, w.tenant, t.run);
    expect(e.filter((x) => x.payload.tool === 'ask_person').map((x) => x.type)).toEqual([
      'TOOL_REQUESTED',
      'TOOL_ALLOWED',
      'TOOL_SUCCEEDED',
    ]);
    expect((await decisions(t)).questions[0]!.status).toBe('answered');
  });

  it('a declined question lets the run continue without an answer', async () => {
    const t = await turnFor('ask-decline');
    const asked = await pendingQuestion(t);
    await w.alice
      .post(
        `${turnPath(sid, t.turn)}/questions/${asked.id}/decline`,
        { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest },
        w.h,
      )
      .expect(201);
    expect((await finished(t.run)).state).toBe('succeeded');
    expect(await outputOf(t.run)).toContain('The person declined to answer');
  });
});

describe('hosted 14e: invocation decisions', () => {
  it('waits for an allow, consumes it once immediately before the effect', async () => {
    const before = ops.seen;
    const t = await turnFor('allow');
    const inv = await pendingInvocation(t);
    expect(inv.tool).toBe('http:ops');
    // The card shows redacted arguments; the digest binds the real ones.
    expect(JSON.stringify(inv.argumentsRedacted)).not.toContain('sk-live-secret');
    expect(inv.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await approvals(t.run)).toBe(0);
    expect((await decide(t, inv.id, inv.requestDigest, 'allow')).status).toBe(201);
    expect((await finished(t.run)).state).toBe('succeeded');
    expect(await uses(t.run)).toBe(1);
    // The allowed call took its normal path once: one approval request, nothing sent upstream.
    expect(await approvals(t.run)).toBe(1);
    expect(ops.seen).toBe(before);
    const e = await events(w.alice, w.tenant, t.run);
    const allowed = e.find((x) => x.type === 'TOOL_ALLOWED' && x.payload.tool === 'http:ops');
    expect(allowed?.payload.decisionRequestId).toBe(inv.id);
    expect(e.some((x) => x.type === 'TOOL_SUCCEEDED' && x.payload.tool === 'http:ops')).toBe(true);
  });

  it('a denial prevents the effect', async () => {
    const t = await turnFor('deny');
    const inv = await pendingInvocation(t);
    expect((await decide(t, inv.id, inv.requestDigest, 'deny')).status).toBe(201);
    expect((await finished(t.run)).state).toBe('succeeded');
    expect(await uses(t.run)).toBe(0);
    expect(await approvals(t.run)).toBe(0);
    const rejected = (await events(w.alice, w.tenant, t.run)).find(
      (x) => x.type === 'TOOL_REJECTED' && x.payload.tool === 'http:ops',
    );
    expect(String(rejected?.payload.reason)).toContain('denied');
    expect(await outputOf(t.run)).toContain('denied this call');
  });

  it('a grant revoked between allow and use stops the effect, across a restart', async () => {
    const t = await turnFor('revoke');
    const inv = await pendingInvocation(t);
    await stopWorker();
    expect((await decide(t, inv.id, inv.requestDigest, 'allow')).status).toBe(201);
    await setPolicy(['task_details']);
    try {
      await startWorker();
      expect((await finished(t.run)).state).toBe('succeeded');
    } finally {
      await setPolicy(['task_details', 'http:ops']);
    }
    expect(await uses(t.run)).toBe(0);
    expect(await approvals(t.run)).toBe(0);
    expect(await requests(t.run)).toBe(1);
    const rejected = (await events(w.alice, w.tenant, t.run)).find(
      (x) => x.type === 'TOOL_REJECTED' && x.payload.tool === 'http:ops',
    );
    expect(String(rejected?.payload.reason)).toContain('session_invocation_changed');
  });
});

describe('hosted 14d: interjections at a model-step boundary', () => {
  const draftsOf = async () =>
    DraftQueue.parse(
      (await w.alice.get(`/v1/cowork-sessions/${sid}/draft-queue`, w.h).expect(200)).body,
    );
  const supported = (turn: string) =>
    until(async () =>
      (await draftsOf()).targets.find((x) => x.identity.turnId === turn)?.interjection ===
      'supported'
        ? true
        : undefined,
    );
  const interject = async (t: { turn: string; run: string }, body: string) => {
    const tool = (
      await q<{ r: string }>(`SELECT tool_revision r FROM cowork_session_turns WHERE id = $1`, [
        t.turn,
      ])
    )[0]!.r;
    const r = await w.alice.post(
      `${turnPath(sid, t.turn)}/interjections`,
      { clientSendId: randomUUID(), body, runId: t.run, toolRevision: tool },
      w.h,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return QueuedDraftResult.parse(r.body).draft;
  };

  it('includes the note once in the next step and acknowledges its digest', async () => {
    const t = await turnFor('interject');
    // The first fetch (before the first step) declares the protocol for this turn only.
    await supported(t.turn);
    const d = await interject(t, NOTE);
    expect((await finished(t.run)).state).toBe('succeeded');
    expect(await outputOf(t.run)).toContain('Saw the note.');
    const steps = seen.get('interject')!;
    const last = steps[steps.length - 1]!;
    expect(last.filter((m) => String(m.content).includes(NOTE))).toHaveLength(1);
    expect(steps[0]!.some((m) => String(m.content).includes(NOTE))).toBe(false);
    const after = (await draftsOf()).items.find((x) => x.id === d.id);
    // An acknowledged interjection may already have left the personal queue view.
    if (after) expect(after.state).toBe('acknowledged');
    const row = await q<{ state: string; digest: string }>(
      `SELECT state, payload_digest digest FROM cowork_session_queued_drafts WHERE id = $1`,
      [d.id],
    );
    expect(row[0]).toEqual({ state: 'acknowledged', digest: d.payloadDigest });
  });

  it('a note that races completion returns to its author and never reaches a successor', async () => {
    const t = await turnFor('late');
    await supported(t.turn);
    // Sent during the run's last step: it finishes without fetching again.
    const d = await interject(t, LATE);
    expect((await finished(t.run)).state).toBe('succeeded');
    const back = await until(async () => {
      const x = (await draftsOf()).items.find((i) => i.id === d.id);
      return x && x.state !== 'submitted' ? x : undefined;
    });
    expect(back.state).toBe('queued');
    expect(back.failure?.code).toBe('session_interjection_target_completed');
    // A successor turn's run never sees it.
    const next = await turnFor('successor');
    expect((await finished(next.run)).state).toBe('succeeded');
    expect(await outputOf(next.run)).toContain('Clean.');
  });
});
