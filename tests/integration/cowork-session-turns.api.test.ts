import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  ExecutionPolicy,
  InvitationCreated,
  SessionAppended,
  SessionTurnList,
  Task,
  TurnActions,
  TurnCreated,
  TurnDetail,
  TurnEventPage,
  TurnPreview,
  mergeTurnEvents,
  toolCards,
  turnCopyText,
  type TurnCommand,
  type TurnEvent,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Cowork 14c (ADR-0237): a governed live turn from a session. Real PostgreSQL (RLS as
 * app_runtime), Keycloak tokens, Temporal and the Rust workflows with a scripted test model. Two
 * populated sessions; the worker is started only after the first turn is dispatched (it resumes
 * from the durable intent); the superuser only seeds a plan draft, marks tasks ready and switches
 * the projection trigger off to stand in for a lost projection.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker | undefined;
let alice: ApiClient; // owner
let dave: ApiClient; // member, participant of session A
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let agent: string;
const queue = `turns-${randomUUID()}`;
const ids: Record<string, string> = {};
const CURSOR_KEY = 'test-only-cursor-key-0123456789abcdef';

let finalDelay = 0;
const model = new ScriptedModel((_s, messages) =>
  (messages as { role: string }[]).some((m) => m.role === 'tool')
    ? {
        content: 'Done: the task is clear and ready for review.',
        promptTokens: 3,
        completionTokens: 5,
        delayMs: finalDelay,
      }
    : {
        content: 'Reading the task first.',
        toolCalls: [{ id: `td_${randomUUID().slice(0, 6)}`, name: 'task_details', arguments: {} }],
        promptTokens: 3,
        completionTokens: 4,
      },
);

const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];
const session = async (who: ApiClient, project: string, title: string) =>
  CoworkSessionCreated.parse(
    (
      await who
        .post(
          `/v1/projects/${project}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          h,
        )
        .expect(201)
    ).body,
  ).session;
const append = async (who: ApiClient, sid: string, expectedRevision: number, body: string) =>
  SessionAppended.parse(
    (
      await who
        .post(
          `/v1/cowork-sessions/${sid}/messages`,
          { clientMessageId: randomUUID(), expectedRevision, body },
          h,
        )
        .expect(201)
    ).body,
  );
const readyTask = async (project: string, title: string) => {
  const t = Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body,
  );
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
  return t.id;
};
const actions = async (who: ApiClient, sid: string) =>
  TurnActions.parse((await who.get(`/v1/cowork-sessions/${sid}/turn-actions`, h).expect(200)).body);
const preview = async (who: ApiClient, sid: string, command: TurnCommand) => {
  const r = await who.post(`/v1/cowork-sessions/${sid}/turns/preview`, { command }, h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return TurnPreview.parse(r.body);
};
const create = (who: ApiClient, sid: string, body: Record<string, unknown>) =>
  who.post(`/v1/cowork-sessions/${sid}/turns`, body, h);
const detail = async (who: ApiClient, sid: string, tid: string) =>
  TurnDetail.parse((await who.get(`/v1/cowork-sessions/${sid}/turns/${tid}`, h).expect(200)).body);
const page = async (who: ApiClient, sid: string, tid: string, cursor?: string, limit = 100) =>
  TurnEventPage.parse(
    (
      await who
        .get(
          `/v1/cowork-sessions/${sid}/turns/${tid}/events?${new URLSearchParams({
            limit: String(limit),
            ...(cursor ? { cursor } : {}),
          })}`,
          h,
        )
        .expect(200)
    ).body,
  );
async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
/** A cursor exactly as the API seals one (HMAC over scope and payload), for expiry. */
function sealed(scope: string, payload: object) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const tag = createHmac('sha256', CURSOR_KEY).update(`${scope}\n${body}`).digest('base64url');
  return `${body}.${tag}`;
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: queue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'session-turns');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  ids.policyVersion = String(cur.version);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Engineer',
          instructions: 'Work.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  // Two populated sessions in two projects; dave participates in A only.
  const a = await session(alice, p.commerceProject, 'Export launch');
  const b = await session(alice, p.analyticsProject, 'Funnel review');
  ids.a = a.id;
  ids.b = b.id;
  await append(alice, a.id, 0, 'Context: markets are ranked.');
  await append(alice, b.id, 0, 'Context: funnel numbers are in.');
  await alice
    .put(
      `/v1/cowork-sessions/${a.id}/participants/${ids.dave}`,
      { canManage: false },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  await append(dave, a.id, 1, 'I can follow along.');
  ids.taskA = await readyTask(p.commerceProject, 'Draft the export checklist');
  ids.taskA2 = await readyTask(p.commerceProject, 'Price the shipping options');
  ids.taskB = await readyTask(p.analyticsProject, 'Summarize the funnel');
  ids.objective = (
    await alice
      .post(`/v1/companies/${p.company}/objectives`, { title: 'Grow exports' }, h)
      .expect(201)
  ).body.id as string;
  const [plan] = await q<{ id: string }>(
    `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, model_routes, limits, status, planning_run_id, dispatch_deadline,
       created_by, updated_by)
     VALUES ($1,$2,$3,1,'Grow exports','',$4,'Commerce',$5,1,'Ada','Plan.',ARRAY['test:scripted'],
       '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','ready',
       gen_random_uuid(), now() + interval '1 hour', $6, $6) RETURNING id`,
    [tenant, p.company, ids.objective, p.commerceProject, agent, ids.alice],
  );
  ids.plan = plan!.id;
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('Cowork 14c: composer aids', () => {
  it('offers /run with the project’s ready tasks, editable suggestions and only my own history', async () => {
    const a = await actions(dave, ids.a);
    expect(a.role).toBe('participant');
    expect(a.actions).toEqual([
      expect.objectContaining({ name: 'run', usage: '/run', eligible: true, reason: null }),
    ]);
    expect(a.tasks.map((t) => t.id).sort()).toEqual([ids.taskA, ids.taskA2].sort());
    expect(a.employees).toEqual([{ id: agent, name: 'Ada' }]);
    expect(a.plans.map((x) => x.id)).toEqual([ids.plan]);
    expect(a.suggestions.length).toBeGreaterThan(0);
    expect(a.suggestions[0]!.command.name).toBe('run');
    // Input history is personal: dave sees his own message, never alice's.
    expect(a.inputHistory).toEqual(['I can follow along.']);
    const b = await actions(alice, ids.b);
    expect(b.tasks.map((t) => t.id)).toEqual([ids.taskB]);
    expect(b.inputHistory).toEqual(['Context: funnel numbers are in.']);
  });

  it('previews the exact effect and writes nothing', async () => {
    const before = await q<{ n: string }>(`SELECT count(*) n FROM agent_runs`);
    const v = await preview(alice, ids.a, {
      name: 'run',
      taskId: ids.taskA,
      agentId: agent,
      planDraftId: ids.plan,
    });
    expect(v.startable).toBe(true);
    expect(v.refusal).toBeNull();
    expect(v.effect.scope).toMatchObject({
      projectId: p.commerceProject,
      taskId: ids.taskA,
      taskTitle: 'Draft the export checklist',
      agentName: 'Ada',
    });
    expect(v.effect.effectiveTools).toContain('task_details');
    expect(v.effect.maximumChargeMicros).toBeGreaterThanOrEqual(0);
    expect(v.effect.plan).toMatchObject({ planDraftId: ids.plan, version: 1 });
    expect(v.sessionRevision).toBe(2);
    expect((await q<{ n: string }>(`SELECT count(*) n FROM agent_runs`))[0]!.n).toBe(before[0]!.n);
    // The same review twice yields the same digest.
    const again = await preview(alice, ids.a, {
      name: 'run',
      taskId: ids.taskA,
      agentId: agent,
      planDraftId: ids.plan,
    });
    expect(again.effectDigest).toBe(v.effectDigest);
  });
});

describe('Cowork 14c: one governed turn', () => {
  let turn: string;
  let run: string;
  let early: TurnEvent[] = [];
  let earlyCursor = '';

  it('refuses a stale send basis and a changed effect; nothing runs', async () => {
    const cmd = { name: 'run' as const, taskId: ids.taskA, agentId: agent };
    const v = await preview(alice, ids.a, cmd);
    const stale = await create(alice, ids.a, {
      clientSendId: randomUUID(),
      expectedRevision: 1,
      body: 'Go',
      command: cmd,
      effectDigest: v.effectDigest,
    });
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('precondition_failed');
    const wrong = await create(alice, ids.a, {
      clientSendId: randomUUID(),
      expectedRevision: v.sessionRevision,
      body: 'Go',
      command: cmd,
      effectDigest: `sha256:${'0'.repeat(64)}`,
    });
    expect(wrong.status).toBe(412);
    expect(wrong.body.code).toBe('session_turn_preview_stale');
    expect(
      (
        await q<{ n: string }>(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA])
      )[0]!.n,
    ).toBe('0');
  });

  it('records message, turn and dispatch intent together; a duplicate send is one turn', async () => {
    const cmd = { name: 'run' as const, taskId: ids.taskA, agentId: agent, planDraftId: ids.plan };
    const v = await preview(dave, ids.a, cmd);
    const body = {
      clientSendId: randomUUID(),
      expectedRevision: v.sessionRevision,
      body: 'Please draft the export checklist.',
      command: cmd,
      effectDigest: v.effectDigest,
    };
    // A double click: both requests at once.
    const [r1, r2] = await Promise.all([create(dave, ids.a, body), create(dave, ids.a, body)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const first = TurnCreated.parse((r1.status === 201 ? r1 : r2).body);
    const second = TurnCreated.parse((r1.status === 201 ? r2 : r1).body);
    expect(second.replayed).toBe(true);
    expect(second.turn.id).toBe(first.turn.id);
    turn = first.turn.id;
    run = first.turn.runId;
    expect(first.message).toMatchObject({ sequence: 3, body: body.body, authorId: ids.dave });
    expect(first.message.references.map((r) => r.kind)).toEqual(['task', 'run', 'planDraft']);
    expect(first.turn).toMatchObject({
      taskId: ids.taskA,
      agentId: agent,
      plan: { planDraftId: ids.plan, version: 1 },
      messageSequence: 3,
      effectDigest: v.effectDigest,
      toolRevision: v.effect.toolRevision,
    });
    // One run, one dispatch intent for one authorized send.
    expect(
      (
        await q<{ n: string }>(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskA])
      )[0]!.n,
    ).toBe('1');
    expect(
      (await q<{ n: string }>(`SELECT count(*) n FROM run_dispatches WHERE run_id = $1`, [run]))[0]!
        .n,
    ).toBe('1');
    // The same send ID with other text is refused; nothing else is written.
    const reused = await create(dave, ids.a, { ...body, body: 'Something else' });
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('idempotency_key_reuse');
    // An ordinary append is still inert and moves only the message revision.
    expect(
      SessionTurnList.parse(
        (await alice.get(`/v1/cowork-sessions/${ids.a}/turns`, h).expect(200)).body,
      ).items,
    ).toHaveLength(1);
  });

  it('waits on the durable intent while no worker runs, then resumes when one starts', async () => {
    const d = await detail(alice, ids.a, turn);
    expect(d.result).toBe('live');
    expect(d.events.slice(0, 2).map((e) => e.kind)).toEqual(['plan', 'state']);
    expect(d.events[0]).toMatchObject({ kind: 'plan', planDraftId: ids.plan, version: 1 });
    finalDelay = 3000;
    worker = await startTestWorker(db, queue, () => model);
    // Disconnect after the first text arrives, before the run finishes.
    const seen = await until('the first text', async () => {
      const pg = await page(dave, ids.a, turn);
      return pg.items.some((e) => e.kind === 'text') ? pg : undefined;
    });
    early = seen.items;
    earlyCursor = seen.cursor!;
    expect(seen.result).toBe('live');
  }, 120_000);

  it('continues at the next event after reconnecting, without repeating text or cards', async () => {
    await waitForRun(alice, tenant, run, (r) => r.state === 'succeeded', 60_000);
    const rest = await page(dave, ids.a, turn, earlyCursor);
    expect(rest.items[0]!.sequence).toBe(early.at(-1)!.sequence + 1);
    expect(rest.result).toBe('terminal');
    // Replaying the earlier cursor returns the same overlap; merging never duplicates.
    const overlap = await page(dave, ids.a, turn, earlyCursor);
    const all = mergeTurnEvents(mergeTurnEvents(early, rest.items), overlap.items);
    expect(all.map((e) => e.sequence)).toEqual(all.map((_, i) => i + 1));
    expect(new Set(all.map((e) => e.sourceEventId)).size).toBe(all.length);
    expect(all.filter((e) => e.kind === 'text').map((e) => e.kind === 'text' && e.text)).toEqual([
      'Reading the task first.',
      'Done: the task is clear and ready for review.',
    ]);
    const cards = toolCards(all);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ tool: 'task_details', state: 'succeeded' });
    expect(all.at(-1)).toMatchObject({ kind: 'terminal', outcome: 'completed' });
    // Server timestamps are in order.
    const times = all.map((e) => Date.parse(e.occurredAt));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
    // The durable projection equals what the stream delivered.
    const d = await detail(alice, ids.a, turn);
    expect(d.events).toEqual(all);
    expect(d.result).toBe('terminal');
    expect(d.turn.state).toBe('completed');
    expect(d.run).toMatchObject({ state: 'succeeded' });
    // Copy turn: only what the turn shows.
    const copy = turnCopyText({
      prompt: 'Please draft the export checklist.',
      events: d.events,
      output: d.run!.output,
    });
    expect(copy).toContain('Reading the task first.');
    expect(copy).toContain('[task_details: succeeded]');
    expect(copy).not.toContain('Context: markets are ranked.');
  }, 90_000);

  it('answers cursorExpired for an old cursor; the projection recovers the stream', async () => {
    const d = await detail(alice, ids.a, turn);
    const scope = `cowork-turn-events:${tenant}:${ids.dave}:${ids.a}:${turn}`;
    const old = sealed(scope, { after: 2, at: Math.floor(Date.now() / 1000) - 16 * 60 });
    const r = await page(dave, ids.a, turn, old);
    expect(r).toMatchObject({ result: 'cursorExpired', items: [], cursor: null });
    // A fresh cursor of the same position still works.
    const fresh = sealed(scope, { after: 2, at: Math.floor(Date.now() / 1000) });
    const again = await page(dave, ids.a, turn, fresh);
    expect(again.items.map((e) => e.sequence)).toEqual(
      d.events.filter((e) => e.sequence > 2).map((e) => e.sequence),
    );
  });
});

describe('Cowork 14c: the second session and a lost projection', () => {
  it('keeps turns per session and recovers missed events from the run', async () => {
    finalDelay = 0;
    const cmd = { name: 'run' as const, taskId: ids.taskB, agentId: agent };
    const v = await preview(alice, ids.b, cmd);
    await db.su.query(`ALTER TABLE run_events DISABLE TRIGGER run_events_cowork_turn_projection`);
    let created;
    try {
      const r = await create(alice, ids.b, {
        clientSendId: randomUUID(),
        expectedRevision: v.sessionRevision,
        body: 'Summarize the funnel, please.',
        command: cmd,
        effectDigest: v.effectDigest,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      created = TurnCreated.parse(r.body);
      await waitForRun(alice, tenant, created.turn.runId, (x) => x.state === 'succeeded', 60_000);
      const [held] = await q<{ n: string }>(
        `SELECT count(*) n FROM cowork_session_turn_events WHERE turn_id = $1`,
        [created.turn.id],
      );
      expect(held!.n).toBe('1'); // only the queued event caught up at creation
    } finally {
      await db.su.query(`ALTER TABLE run_events ENABLE TRIGGER run_events_cowork_turn_projection`);
    }
    const d = await detail(alice, ids.b, created.turn.id);
    expect(d.result).toBe('terminal');
    expect(d.events.map((e) => e.sequence)).toEqual(d.events.map((_, i) => i + 1));
    expect(d.events.at(-1)).toMatchObject({ kind: 'terminal', outcome: 'completed' });
    const runEvents = await q<{ n: string }>(
      `SELECT count(*) n FROM run_events WHERE run_id = $1`,
      [created.turn.runId],
    );
    expect(String(d.events.length)).toBe(runEvents[0]!.n);
    // Turns are listed per session; one session's turn is not found under the other.
    const listA = SessionTurnList.parse(
      (await alice.get(`/v1/cowork-sessions/${ids.a}/turns`, h).expect(200)).body,
    );
    const listB = SessionTurnList.parse(
      (await alice.get(`/v1/cowork-sessions/${ids.b}/turns`, h).expect(200)).body,
    );
    expect(listB.items.map((t) => t.id)).toEqual([created.turn.id]);
    expect(listA.items.map((t) => t.id)).not.toContain(created.turn.id);
    await alice.get(`/v1/cowork-sessions/${ids.a}/turns/${created.turn.id}`, h).expect(404);
  }, 90_000);

  it('purges turns and their projection with a deleted session', async () => {
    const [{ id: tid }] = (await q<{ id: string }>(
      `SELECT id FROM cowork_session_turns WHERE session_id = $1`,
      [ids.b],
    )) as [{ id: string }];
    await alice.delete(`/v1/cowork-sessions/${ids.b}`, h).expect(204);
    await alice.get(`/v1/cowork-sessions/${ids.b}/turns/${tid}`, h).expect(404);
    await db.su.query(`SELECT public.cowork_session_purge($1)`, [tenant]);
    const left = await q<{ n: string }>(
      `SELECT (SELECT count(*) FROM cowork_session_turns WHERE id = $1)
            + (SELECT count(*) FROM cowork_session_turn_events WHERE turn_id = $1) AS n`,
      [tid],
    );
    expect(left[0]!.n).toBe('0');
    // The run and its events are separate records and stay.
    expect(
      (
        await q<{ n: string }>(`SELECT count(*) n FROM agent_runs WHERE task_id = $1`, [ids.taskB])
      )[0]!.n,
    ).toBe('1');
  });
});
