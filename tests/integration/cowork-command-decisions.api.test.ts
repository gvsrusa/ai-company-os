import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionCommandStops, SessionDecisionRequestState, TurnEventPage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { readyTask, startTurn, usageWorld, type UsageWorld } from '../support/session-usage.js';
import {
  ask,
  backend,
  digestOf,
  invocation,
  outcome,
  question,
  readDecisions,
  registerCommand,
  turnPath,
  type Backend,
} from '../support/command-decisions.js';

/**
 * Cowork 14e: structured questions, invocation decisions and named command stops of one turn.
 * Real PostgreSQL (RLS as app_runtime), Keycloak tokens and Temporal without a worker, so the
 * dispatched run stays put; the superuser only marks it running, as the worker would. The run's
 * side is exercised through the API with a run envelope signed by the deployment key.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
let sid: string;
let t: { turn: string; run: string };
let b: Backend;
let toolRevision: string;

const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];

async function freshTurn(title: string) {
  const task = await readyTask(w, db, w.p.analyticsProject, title);
  const x = await startTurn(w.alice, w.h, sid, task, u.agent);
  await db.su.query(`UPDATE agent_runs SET state = 'running', started_at = now() WHERE id = $1`, [
    x.run,
  ]);
  return x;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'command-decisions');
  u = await usageWorld(w);
  sid = u.ids.a!;
  t = await freshTurn('Plan the launch');
  b = backend(api, w.tenant, t.run);
  toolRevision = (
    await q<{ r: string }>(`SELECT tool_revision r FROM cowork_session_turns WHERE id = $1`, [
      t.turn,
    ])
  )[0]!.r;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

const answerPath = (rid: string) => `${turnPath(sid, t.turn)}/questions/${rid}/answer`;

describe('Cowork 14e: questions', () => {
  it('restores a pending question after reload, anchored in the turn stream', async () => {
    const asked = await ask(b, question());
    expect(asked.status).toBe('pending');
    const d = await readDecisions(w.alice, w.h, sid, t.turn);
    const shown = d.questions.find((x) => x.id === asked.id)!;
    expect(shown).toMatchObject({ status: 'pending', canDecide: true, mode: 'single' });
    expect(shown.anchorSequence).toBeGreaterThan(0);
    const events = TurnEventPage.parse(
      (await w.alice.get(`${turnPath(sid, t.turn)}/events`, w.h).expect(200)).body,
    );
    expect(events.items).toContainEqual(
      expect.objectContaining({
        sequence: shown.anchorSequence,
        kind: 'activity',
        type: 'QUESTION_REQUESTED',
      }),
    );
    // A reader (participant, not the starter) sees it but cannot decide.
    const reader = await readDecisions(w.dave, w.h, sid, t.turn);
    expect(reader.canDecide).toBe(false);
    expect(reader.questions.find((x) => x.id === asked.id)!.canDecide).toBe(false);
  });

  it('replays a retried creation and refuses a reused key with another body', async () => {
    const body = question();
    const first = await ask(b, body);
    const again = await b.ask(body);
    expect(again.status).toBe(200);
    expect(SessionDecisionRequestState.parse(again.body).id).toBe(first.id);
    const changed = await b.ask({ ...body, prompt: 'Something else?' });
    expect(changed.status).toBe(422);
    expect(changed.body.code).toBe('idempotency_key_reuse');
  });

  it('resolves once when an answer and a decline race', async () => {
    const asked = await ask(b, question());
    const [a, d] = await Promise.all([
      w.alice.post(
        answerPath(asked.id),
        { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest, optionIds: ['eu'] },
        w.h,
      ),
      w.alice.post(
        `${turnPath(sid, t.turn)}/questions/${asked.id}/decline`,
        { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest },
        w.h,
      ),
    ]);
    const statuses = [a.status, d.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : d;
    expect(loser.body.code).toBe('session_decision_resolved');
    const n = await q<{ n: string }>(
      `SELECT count(*) n FROM cowork_turn_decision_responses WHERE request_id = $1`,
      [asked.id],
    );
    expect(Number(n[0]!.n)).toBe(1);
    const status = SessionDecisionRequestState.parse((await b.status(asked.id)).body);
    expect(['answered', 'declined']).toContain(status.status);
  });

  it('answers multiple choice and bounded text exactly, replaying the same client decision', async () => {
    const multi = await ask(
      b,
      question({
        mode: 'multiple',
        options: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' },
          { id: 'c', label: 'C' },
        ],
        minSelections: 1,
        maxSelections: 2,
      }),
    );
    const bad = await w.alice.post(
      answerPath(multi.id),
      {
        clientDecisionId: randomUUID(),
        requestDigest: multi.requestDigest,
        optionIds: ['a', 'b', 'c'],
      },
      w.h,
    );
    expect(bad.status).toBe(400);
    const body = {
      clientDecisionId: randomUUID(),
      requestDigest: multi.requestDigest,
      optionIds: ['c', 'a'],
    };
    const ok = await w.alice.post(answerPath(multi.id), body, w.h);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(outcome(ok.body).result).toBe('recorded');
    const replay = await w.alice.post(answerPath(multi.id), body, w.h);
    expect(replay.status).toBe(200);
    expect(outcome(replay.body).result).toBe('replayed');
    const reuse = await w.alice.post(answerPath(multi.id), { ...body, optionIds: ['a'] }, w.h);
    expect(reuse.status).toBe(422);
    const status = SessionDecisionRequestState.parse((await b.status(multi.id)).body);
    expect(status).toMatchObject({ status: 'answered', answer: { optionIds: ['c', 'a'] } });

    const text = await ask(b, question({ mode: 'text', options: undefined, maxLength: 5 }));
    const long = await w.alice.post(
      answerPath(text.id),
      { clientDecisionId: randomUUID(), requestDigest: text.requestDigest, text: 'too long' },
      w.h,
    );
    expect(long.status).toBe(400);
    const short = await w.alice.post(
      answerPath(text.id),
      { clientDecisionId: randomUUID(), requestDigest: text.requestDigest, text: 'ok' },
      w.h,
    );
    expect(short.status).toBe(201);
  });

  it('refuses an expired question and a stale digest, changing nothing', async () => {
    const asked = await ask(b, question({ expiresInSeconds: 30 }));
    const stale = await w.alice.post(
      answerPath(asked.id),
      { clientDecisionId: randomUUID(), requestDigest: digestOf('other'), optionIds: ['eu'] },
      w.h,
    );
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('session_decision_stale');
    await db.su.query(
      `ALTER TABLE cowork_turn_decision_requests DISABLE TRIGGER cowork_turn_decision_requests_append_only`,
    );
    await db.su.query(
      `UPDATE cowork_turn_decision_requests SET expires_at = created_at + interval '1 millisecond' WHERE id = $1`,
      [asked.id],
    );
    await db.su.query(
      `ALTER TABLE cowork_turn_decision_requests ENABLE TRIGGER cowork_turn_decision_requests_append_only`,
    );
    const late = await w.alice.post(
      answerPath(asked.id),
      { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest, optionIds: ['eu'] },
      w.h,
    );
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('session_decision_expired');
    const d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.questions.find((x) => x.id === asked.id)!.status).toBe('expired');
  });
});

describe('Cowork 14e: invocation decisions', () => {
  const decide = (rid: string, digest: string, decision: 'allow' | 'deny') =>
    w.alice.post(
      `${turnPath(sid, t.turn)}/invocations/${rid}/decision`,
      { clientDecisionId: randomUUID(), requestDigest: digest, decision },
      w.h,
    );

  it('shows redacted details and consequences; an allow applies once to those arguments', async () => {
    const body = invocation(toolRevision);
    const asked = await ask(b, body);
    expect(asked.authorityRevision).toMatch(/^sha256:/);
    const shown = (await readDecisions(w.alice, w.h, sid, t.turn)).invocations.find(
      (x) => x.id === asked.id,
    )!;
    expect(shown).toMatchObject({
      tool: 'task_details',
      argumentsRedacted: body.argumentsRedacted,
      consequences: body.consequences,
      status: 'pending',
    });
    // Using before the decision is refused.
    const early = await b.use(asked.id, { argumentsDigest: body.argumentsDigest, toolRevision });
    expect(early.body.code).toBe('session_invocation_not_allowed');
    expect((await decide(asked.id, asked.requestDigest, 'allow')).status).toBe(201);
    // A changed argument needs a new decision.
    const changed = await b.use(asked.id, { argumentsDigest: digestOf('other'), toolRevision });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('session_invocation_changed');
    const used = await b.use(asked.id, { argumentsDigest: body.argumentsDigest, toolRevision });
    expect(used.status, JSON.stringify(used.body)).toBe(200);
    expect(used.body.result).toBe('authorized');
    const twice = await b.use(asked.id, { argumentsDigest: body.argumentsDigest, toolRevision });
    expect(twice.body.code).toBe('session_invocation_used');
    const after = (await readDecisions(w.alice, w.h, sid, t.turn)).invocations.find(
      (x) => x.id === asked.id,
    )!;
    expect(after.status).toBe('allowed');
    expect(after.usedAt).not.toBeNull();
  });

  it('prevents the effect after a denial, and resolves allow/deny races once', async () => {
    const body = invocation(toolRevision);
    const asked = await ask(b, body);
    const [x, y] = await Promise.all([
      decide(asked.id, asked.requestDigest, 'allow'),
      decide(asked.id, asked.requestDigest, 'deny'),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const denied = await ask(b, invocation(toolRevision));
    expect((await decide(denied.id, denied.requestDigest, 'deny')).status).toBe(201);
    const refused = await b.use(denied.id, {
      argumentsDigest: (
        await q<{ d: string }>(
          `SELECT arguments_digest d FROM cowork_turn_decision_requests WHERE id = $1`,
          [denied.id],
        )
      )[0]!.d,
      toolRevision,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('session_invocation_not_allowed');
  });

  it('requires a new decision once the grant changes after an allow', async () => {
    const body = invocation(toolRevision);
    const asked = await ask(b, body);
    expect((await decide(asked.id, asked.requestDigest, 'allow')).status).toBe(201);
    await db.su.query(`UPDATE agents SET allowed_tools = '{}' WHERE id = $1`, [u.agent]);
    try {
      const r = await b.use(asked.id, { argumentsDigest: body.argumentsDigest, toolRevision });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('session_invocation_changed');
      // And no new invocation request can be asked for an ungranted tool.
      const none = await b.ask(invocation(toolRevision));
      expect(none.body.code).toBe('session_invocation_unavailable');
    } finally {
      await db.su.query(`UPDATE agents SET allowed_tools = '{task_details}' WHERE id = $1`, [
        u.agent,
      ]);
    }
  });

  it('refuses an invocation on another effective-tool revision', async () => {
    const r = await b.ask(invocation(digestOf('another revision')));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_invocation_unavailable');
  });
});

describe('Cowork 14e: command stops', () => {
  it('stops one named command while its sibling and the turn continue', async () => {
    const tests = await registerCommand(b, { name: 'pnpm test', instanceId: 'pid-41' });
    const build = await registerCommand(b, { name: 'pnpm build', instanceId: 'pid-42' });
    let d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.commands.find((c) => c.id === tests.id)).toMatchObject({
      state: 'running',
      stopStatus: 'none',
      canStop: true,
    });
    const stop = await w.alice.post(
      `${turnPath(sid, t.turn)}/commands/${tests.id}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(stop.status, JSON.stringify(stop.body)).toBe(201);
    // The request alone is not a stop.
    d = outcome(stop.body).decisions;
    expect(d.commands.find((c) => c.id === tests.id)).toMatchObject({
      state: 'running',
      stopStatus: 'requested',
      canStop: false,
    });
    const pending = SessionCommandStops.parse((await b.stops().expect(200)).body);
    expect(pending.items.map((i) => [i.commandId, i.instanceId, i.generation])).toEqual([
      [tests.id, 'pid-41', 1],
    ]);
    expect((await b.receipt(tests.id, { generation: 1, kind: 'acknowledged' })).status).toBe(201);
    expect((await b.receipt(tests.id, { generation: 1, kind: 'terminated' })).status).toBe(201);
    // The sibling completes normally.
    expect((await b.receipt(build.id, { generation: 1, kind: 'exited', exitCode: 0 })).status).toBe(
      201,
    );
    d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.commands.find((c) => c.id === tests.id)).toMatchObject({
      state: 'ended',
      ending: 'terminated',
      stopStatus: 'terminated',
    });
    expect(d.commands.find((c) => c.id === build.id)).toMatchObject({
      state: 'ended',
      ending: 'exited',
      stopStatus: 'none',
    });
    expect(d.turnState).toBe('queued');
    // Questions still work on the same turn after the stop.
    await ask(b, question());
    expect(SessionCommandStops.parse((await b.stops().expect(200)).body).items).toEqual([]);
  });

  it('does not offer or accept a stop where the backend advertised none', async () => {
    const c = await registerCommand(b, { stopSupported: false });
    const d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.commands.find((x) => x.id === c.id)).toMatchObject({
      stopStatus: 'unsupported',
      canStop: false,
    });
    const r = await w.alice.post(
      `${turnPath(sid, t.turn)}/commands/${c.id}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_command_stop_unsupported');
    const receipt = await b.receipt(c.id, { generation: 1, kind: 'terminated' });
    expect(receipt.body.code).toBe('session_command_stop_not_requested');
  });

  it('refuses a late stop for a reused process identifier and never reaches the new command', async () => {
    const old = await registerCommand(b, { instanceId: 'pid-77', generation: 1, name: 'server' });
    expect((await b.receipt(old.id, { generation: 1, kind: 'exited', exitCode: 1 })).status).toBe(
      201,
    );
    const reused = await registerCommand(b, {
      instanceId: 'pid-77',
      generation: 2,
      name: 'server',
    });
    const late = await w.alice.post(
      `${turnPath(sid, t.turn)}/commands/${old.id}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('session_command_terminal');
    const wrongGen = await w.alice.post(
      `${turnPath(sid, t.turn)}/commands/${reused.id}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(wrongGen.status).toBe(412);
    expect(wrongGen.body.code).toBe('session_command_generation_changed');
    expect(SessionCommandStops.parse((await b.stops().expect(200)).body).items).toEqual([]);
    const dup = await b.command({
      clientRequestId: randomUUID(),
      instanceId: 'pid-77',
      generation: 2,
      name: 'server',
      stopSupported: true,
    });
    expect(dup.body.code).toBe('session_command_instance_taken');
  });

  it('keeps an unknown outcome distinct and records one ending only', async () => {
    const c = await registerCommand(b);
    await w.alice
      .post(
        `${turnPath(sid, t.turn)}/commands/${c.id}/stop`,
        { clientDecisionId: randomUUID(), generation: 1 },
        w.h,
      )
      .expect(201);
    expect(
      (await b.receipt(c.id, { generation: 1, kind: 'unknown', detail: 'no answer' })).status,
    ).toBe(201);
    let d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.commands.find((x) => x.id === c.id)).toMatchObject({
      state: 'running',
      stopStatus: 'unknown',
    });
    expect((await b.receipt(c.id, { generation: 1, kind: 'already_terminal' })).status).toBe(201);
    const second = await b.receipt(c.id, { generation: 1, kind: 'terminated' });
    expect(second.body.code).toBe('session_command_terminal');
    d = await readDecisions(w.alice, w.h, sid, t.turn);
    expect(d.commands.find((x) => x.id === c.id)).toMatchObject({
      state: 'ended',
      stopStatus: 'already_terminal',
    });
  });
});

describe('Cowork 14e: the turn ends', () => {
  it('closes pending requests and refuses run writes once the run ended', async () => {
    const x = await freshTurn('Wrap up');
    const bx = backend(api, w.tenant, x.run);
    const asked = await ask(bx, question());
    await db.su.query(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      [x.run],
    );
    await db.su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       SELECT tenant_id, company_id, id, 99, 'RUN_COMPLETED', '{}' FROM agent_runs WHERE id = $1`,
      [x.run],
    );
    const d = await readDecisions(w.alice, w.h, sid, x.turn);
    expect(d.turnState).toBe('completed');
    expect(d.questions[0]!.status).toBe('closed');
    const late = await w.alice.post(
      `${turnPath(sid, x.turn)}/questions/${asked.id}/answer`,
      { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest, optionIds: ['eu'] },
      w.h,
    );
    expect(late.body.code).toBe('session_decision_expired');
    const more = await bx.ask(question());
    expect(more.status).toBe(409);
    expect(more.body.code).toBe('run_effect_refused');
  });
});
