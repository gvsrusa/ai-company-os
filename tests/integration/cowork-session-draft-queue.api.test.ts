import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DraftQueue,
  QueuedDraftResult,
  RunInterjectionAcknowledgement,
  TurnPreview,
  type SessionTurnIdentity,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { queueWorld, turnCount, type QueueWorld } from '../support/draft-queue.js';

/**
 * Cowork 14d (ADR-0242): a personal draft queue, queued sends and targeted interjection. Real
 * PostgreSQL (RLS as app_runtime), Keycloak tokens and the Rust API; the turn's backend is driven
 * through its run-authenticated routes with a real signed envelope. No worker listens, so runs
 * stay queued; the superuser only marks tasks ready and ends turns.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: QueueWorld;
const send = () => randomUUID();

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await queueWorld(api, db, 'queue-int');
}, 120_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('personal queue', () => {
  it('adds, replays, edits, reorders, removes and clears drafts', async () => {
    const sid = w.ids.b!;
    const empty = await w.queue(w.alice, sid);
    expect(empty).toMatchObject({ revision: 0, items: [], targets: [] });
    const client = send();
    const first = await w.queued(w.alice, sid, {
      clientSendId: client,
      expectedRevision: 0,
      body: 'First, list the markets.',
      deliveryMode: 'queue',
    });
    expect(first).toMatchObject({ queueRevision: 1, replayed: false });
    expect(first.draft).toMatchObject({ state: 'queued', position: 1, revision: 1 });
    // The same send ID and text is the same draft; other text is refused.
    const again = await w.add(w.alice, sid, {
      clientSendId: client,
      expectedRevision: 0,
      body: 'First, list the markets.',
      deliveryMode: 'queue',
    });
    expect(again.status).toBe(200);
    expect(QueuedDraftResult.parse(again.body)).toMatchObject({
      replayed: true,
      draft: { id: first.draft.id },
    });
    const reused = await w.add(w.alice, sid, {
      clientSendId: client,
      expectedRevision: 1,
      body: 'Something else.',
      deliveryMode: 'queue',
    });
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('idempotency_key_reuse');
    // A stale queue revision is refused.
    const stale = await w.add(w.alice, sid, {
      clientSendId: send(),
      expectedRevision: 0,
      body: 'Second.',
      deliveryMode: 'queue',
    });
    expect(stale.status).toBe(412);
    const second = await w.queued(w.alice, sid, {
      clientSendId: send(),
      expectedRevision: 1,
      body: 'Second, rank them.',
      deliveryMode: 'queue',
    });
    const third = await w.queued(w.alice, sid, {
      clientSendId: send(),
      expectedRevision: 2,
      body: 'Third, explain the ranking.',
      deliveryMode: 'queue',
    });
    // Edit: If-Match the draft's revision.
    const edited = await w.alice.patch(
      `/v1/cowork-sessions/${sid}/draft-queue/${second.draft.id}`,
      { body: 'Second, rank them by revenue.' },
      { ...w.h, 'If-Match': '"1"' },
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(QueuedDraftResult.parse(edited.body).draft).toMatchObject({
      revision: 2,
      body: 'Second, rank them by revenue.',
    });
    expect(QueuedDraftResult.parse(edited.body).draft.payloadDigest).not.toBe(
      second.draft.payloadDigest,
    );
    const staleEdit = await w.alice.patch(
      `/v1/cowork-sessions/${sid}/draft-queue/${second.draft.id}`,
      { body: 'Lost update.' },
      { ...w.h, 'If-Match': '"1"' },
    );
    expect(staleEdit.status).toBe(412);
    // Two tabs reorder from the same revision: the second is refused, nothing is overwritten.
    const seen = await w.queue(w.alice, sid);
    const order = (ids: string[]) =>
      w.alice.put(
        `/v1/cowork-sessions/${sid}/draft-queue/order`,
        { expectedRevision: seen.revision, order: ids },
        w.h,
      );
    const [tabA, tabB] = await Promise.all([
      order([third.draft.id, first.draft.id, second.draft.id]),
      order([second.draft.id, third.draft.id, first.draft.id]),
    ]);
    expect([tabA.status, tabB.status].sort()).toEqual([200, 412]);
    const winner = tabA.status === 200 ? tabA : tabB;
    const after = await w.queue(w.alice, sid);
    expect(after.items.map((d) => d.id)).toEqual(
      DraftQueue.parse(winner.body).items.map((d) => d.id),
    );
    // An order that leaves a draft out is refused.
    const partial = await w.alice.put(
      `/v1/cowork-sessions/${sid}/draft-queue/order`,
      { expectedRevision: after.revision, order: [first.draft.id] },
      w.h,
    );
    expect(partial.status).toBe(400);
    // Remove one; then send one and clear: the sent one stays.
    await w.alice
      .delete(`/v1/cowork-sessions/${sid}/draft-queue/${third.draft.id}`, {
        ...w.h,
        'If-Match': '"1"',
      })
      .expect(204);
    const sent = await w.submit(w.alice, sid, first.draft.id, {
      expectedRevision: 1,
      sessionRevision: 0,
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const now = await w.queue(w.alice, sid);
    const cleared = await w.alice.delete(`/v1/cowork-sessions/${sid}/draft-queue`, {
      ...w.h,
      'If-Match': `"${now.revision}"`,
    });
    expect(cleared.status).toBe(200);
    const left = DraftQueue.parse(cleared.body).items;
    expect(left.map((d) => [d.id, d.state])).toEqual([[first.draft.id, 'submitted']]);
  });

  it('sends one queued message once, after the messages the person read', async () => {
    const sid = w.ids.b!;
    const q = await w.queue(w.alice, sid);
    const d = await w.queued(w.alice, sid, {
      clientSendId: send(),
      expectedRevision: q.revision,
      body: 'Then summarize.',
      deliveryMode: 'queue',
    });
    const behind = await w.submit(w.alice, sid, d.draft.id, {
      expectedRevision: 1,
      sessionRevision: q.sessionRevision - 1,
    });
    expect(behind.status).toBe(412);
    const ok = await w.submit(w.alice, sid, d.draft.id, {
      expectedRevision: 1,
      sessionRevision: q.sessionRevision,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const r = QueuedDraftResult.parse(ok.body);
    expect(r.draft).toMatchObject({ state: 'submitted' });
    const replay = await w.submit(w.alice, sid, d.draft.id, {
      expectedRevision: 1,
      sessionRevision: q.sessionRevision,
    });
    expect(replay.status).toBe(200);
    expect(QueuedDraftResult.parse(replay.body)).toMatchObject({
      replayed: true,
      draft: { messageId: r.draft.messageId },
    });
    const messages = (await w.alice.get(`/v1/cowork-sessions/${sid}/messages`, w.h).expect(200))
      .body.items as { id: string; body: string; clientMessageId: string }[];
    expect(messages.filter((m) => m.clientMessageId === d.draft.clientSendId)).toHaveLength(1);
  });
});

describe('queued commands', () => {
  it('one executable draft produces one admission and one turn, across retries and a restart', async () => {
    const sid = w.ids.b!;
    const task = await w.readyTask(w.p.commerceProject, 'Rank markets by margin');
    const command = { name: 'run', taskId: task, agentId: w.agent };
    const q = await w.queue(w.alice, sid);
    const d = await w.queued(w.alice, sid, {
      clientSendId: send(),
      expectedRevision: q.revision,
      body: 'Please rank the markets.',
      deliveryMode: 'queue',
      command,
    });
    const p = await w.alice.post(`/v1/cowork-sessions/${sid}/turns/preview`, { command }, w.h);
    const v = TurnPreview.parse(p.body);
    const before = await turnCount(w.alice, w.h, sid);
    // Without the review the command is not sent.
    const unbound = await w.submit(w.alice, sid, d.draft.id, {
      expectedRevision: 1,
      sessionRevision: v.sessionRevision,
    });
    expect(unbound.status).toBe(400);
    const wrong = await w.submit(w.alice, sid, d.draft.id, {
      expectedRevision: 1,
      sessionRevision: v.sessionRevision,
      effectDigest: `sha256:${'0'.repeat(64)}`,
    });
    expect(wrong.status).toBe(412);
    expect(wrong.body.code).toBe('session_turn_preview_stale');
    const body = {
      expectedRevision: 1,
      sessionRevision: v.sessionRevision,
      effectDigest: v.effectDigest,
    };
    const [x, y] = await Promise.all([
      w.submit(w.alice, sid, d.draft.id, body),
      w.submit(w.alice, sid, d.draft.id, body),
    ]);
    expect([x.status, y.status].sort(), JSON.stringify([x.body, y.body])).toEqual([200, 201]);
    const turn = QueuedDraftResult.parse(x.status === 201 ? x.body : y.body).draft.turnId;
    expect(turn).toBeTruthy();
    await api.restart();
    const after = await w.submit(w.alice, sid, d.draft.id, body);
    expect(after.status).toBe(200);
    expect(QueuedDraftResult.parse(after.body).draft.turnId).toBe(turn);
    expect(await turnCount(w.alice, w.h, sid)).toBe(before + 1);
    const runs = await db.su.query(`SELECT count(*)::int AS n FROM agent_runs WHERE task_id = $1`, [
      task,
    ]);
    expect(runs.rows[0].n).toBe(1);
  });
});

describe('targeted interjection', () => {
  let t1: SessionTurnIdentity;
  let t2: SessionTurnIdentity;
  beforeAll(async () => {
    t1 = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Summarize the funnel'));
    t2 = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Chart the drop-off'));
  });
  const interjection = async (target: SessionTurnIdentity, body: string) => {
    const q = await w.queue(w.alice, w.ids.a!);
    return w.add(w.alice, w.ids.a!, {
      clientSendId: send(),
      expectedRevision: q.revision,
      body,
      deliveryMode: 'interject',
      target,
    });
  };

  it('offers ordinary queueing until the turn backend declares the protocol', async () => {
    const q = await w.queue(w.alice, w.ids.a!);
    expect(q.targets.map((t) => [t.identity.turnId, t.interjection])).toEqual(
      expect.arrayContaining([
        [t1.turnId, 'unsupported'],
        [t2.turnId, 'unsupported'],
      ]),
    );
    const r = await interjection(t1, 'Use last month only.');
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('session_interjection_unsupported');
    const direct = await w.alice.post(
      `/v1/cowork-sessions/${w.ids.a}/turns/${t1.turnId}/interjections`,
      { clientSendId: send(), body: 'Now.', runId: t1.runId, toolRevision: t1.toolRevision },
      w.h,
    );
    expect(direct.body.code).toBe('session_interjection_unsupported');
    // The backend's first fetch declares the protocol for its own turn only.
    expect((await w.fetched(t1.runId)).items).toEqual([]);
    expect((await w.fetched(t2.runId)).protocol).toBe('interjection.v1');
    const q2 = await w.queue(w.alice, w.ids.a!);
    expect(q2.targets.find((t) => t.identity.turnId === t1.turnId)?.interjection).toBe('supported');
  });

  it('delivers to the named turn and carries its acknowledgement', async () => {
    const r = await interjection(t1, 'Use last month only.');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const d = QueuedDraftResult.parse(r.body).draft;
    expect(d.target).toEqual(t1);
    const sent = await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: 1 });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(QueuedDraftResult.parse(sent.body).draft.state).toBe('submitted');
    // Only the named turn's run receives it.
    expect((await w.fetched(t2.runId)).items).toEqual([]);
    const got = await w.fetched(t1.runId);
    expect(got.items.map((i) => [i.id, i.body, i.payloadDigest])).toEqual([
      [d.id, 'Use last month only.', d.payloadDigest],
    ]);
    const wrong = await w
      .asRun(t1.runId)
      .ack(d.id, { payloadDigest: `sha256:${'1'.repeat(64)}`, outcome: 'delivered' });
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe('session_interjection_digest_mismatch');
    const other = await w
      .asRun(t2.runId)
      .ack(d.id, { payloadDigest: d.payloadDigest, outcome: 'delivered' });
    expect(other.status).toBe(404);
    const ack = await w
      .asRun(t1.runId)
      .ack(d.id, { payloadDigest: d.payloadDigest, outcome: 'delivered' });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    const a = RunInterjectionAcknowledgement.parse(ack.body);
    expect(a.state).toBe('acknowledged');
    const repeat = RunInterjectionAcknowledgement.parse(
      (
        await w
          .asRun(t1.runId)
          .ack(d.id, { payloadDigest: d.payloadDigest, outcome: 'delivered' })
          .expect(200)
      ).body,
    );
    expect(repeat.acknowledgementId).toBe(a.acknowledgementId);
    const q = await w.queue(w.alice, w.ids.a!);
    expect(q.items.find((x) => x.id === d.id)).toMatchObject({
      state: 'acknowledged',
      acknowledgementId: a.acknowledgementId,
    });
    // A delivered interjection is not fetched again.
    expect((await w.fetched(t1.runId)).items).toEqual([]);
  });

  it('sends directly to one turn, idempotently, and refuses a stale identity', async () => {
    const url = `/v1/cowork-sessions/${w.ids.a}/turns/${t1.turnId}/interjections`;
    const body = {
      clientSendId: send(),
      body: 'Skip the outliers.',
      runId: t1.runId,
      toolRevision: t1.toolRevision,
    };
    const first = await w.alice.post(url, body, w.h);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(QueuedDraftResult.parse(first.body).draft.state).toBe('submitted');
    const again = await w.alice.post(url, body, w.h);
    expect(again.status).toBe(200);
    expect(again.body.draft.id).toBe(first.body.draft.id);
    for (const bad of [
      { ...body, clientSendId: send(), toolRevision: `sha256:${'2'.repeat(64)}` },
      { ...body, clientSendId: send(), runId: t2.runId },
    ]) {
      const r = await w.alice.post(url, bad, w.h);
      expect(r.status).toBe(412);
      expect(r.body.code).toBe('session_interjection_target_stale');
    }
  });

  it('a send racing completion returns for explicit retargeting and never lands on the next turn', async () => {
    const t3 = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Explain a spike'));
    const t4 = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Note the cause'));
    await w.fetched(t3.runId);
    await w.fetched(t4.runId);
    const r = await interjection(t3, 'Check the weekend.');
    const d = QueuedDraftResult.parse(r.body).draft;
    await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: 1 }).expect(201);
    await w.endTurn(t3.turnId);
    const q = await w.queue(w.alice, w.ids.a!);
    const back = q.items.find((x) => x.id === d.id)!;
    expect(back).toMatchObject({
      state: 'queued',
      targetState: 'completed',
      failure: { code: 'session_interjection_target_completed' },
    });
    expect(q.targets.some((t) => t.identity.turnId === t3.turnId)).toBe(false);
    // The next turn's backend never receives it.
    expect((await w.fetched(t4.runId)).items).toEqual([]);
    const again = await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: back.revision });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('session_interjection_target_completed');
    // Explicit retargeting, then it goes to that turn.
    const moved = await w.alice.patch(
      `/v1/cowork-sessions/${w.ids.a}/draft-queue/${d.id}`,
      { target: t4 },
      { ...w.h, 'If-Match': `"${back.revision}"` },
    );
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const m = QueuedDraftResult.parse(moved.body).draft;
    expect(m).toMatchObject({ state: 'queued', failure: null, target: t4 });
    await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: m.revision }).expect(201);
    expect((await w.fetched(t4.runId)).items.map((i) => i.id)).toEqual([d.id]);
  });

  it('a late acknowledgement settles an interjection fenced as outcome unknown', async () => {
    const t5 = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Weigh sources'));
    await w.fetched(t5.runId);
    const sent = async (body: string) => {
      const d = QueuedDraftResult.parse((await interjection(t5, body)).body).draft;
      await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: 1 }).expect(201);
      return d;
    };
    const late = await sent('Prefer primary sources.');
    const refused = await sent('And cite them.');
    expect((await w.fetched(t5.runId)).items).toHaveLength(2);
    await w.endTurn(t5.turnId);
    const q = await w.queue(w.alice, w.ids.a!);
    const fenced = q.items.find((x) => x.id === late.id)!;
    expect(fenced).toMatchObject({
      state: 'outcome_unknown',
      failure: { code: 'session_interjection_outcome_unknown' },
    });
    // Fenced: not edited, removed, cleared or sent again.
    const del = await w.alice.delete(`/v1/cowork-sessions/${w.ids.a}/draft-queue/${late.id}`, {
      ...w.h,
      'If-Match': `"${fenced.revision}"`,
    });
    expect(del.status).toBe(409);
    expect(del.body.code).toBe('session_draft_not_editable');
    const edit = await w.alice.patch(
      `/v1/cowork-sessions/${w.ids.a}/draft-queue/${late.id}`,
      { body: 'x' },
      { ...w.h, 'If-Match': `"${fenced.revision}"` },
    );
    expect(edit.status).toBe(409);
    await w.alice
      .delete(`/v1/cowork-sessions/${w.ids.a}/draft-queue`, {
        ...w.h,
        'If-Match': `"${q.revision}"`,
      })
      .expect(200);
    // The ended turn's backend settles both: one delivered, one refused (editable again).
    const ack = await w
      .asRun(t5.runId)
      .ack(late.id, { payloadDigest: late.payloadDigest, outcome: 'delivered' });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.state).toBe('acknowledged');
    const no = await w.asRun(t5.runId).ack(refused.id, {
      payloadDigest: refused.payloadDigest,
      outcome: 'rejected',
      reason: 'The run had already answered.',
    });
    expect(no.status, JSON.stringify(no.body)).toBe(200);
    const q2 = await w.queue(w.alice, w.ids.a!);
    expect(q2.items.find((x) => x.id === late.id)?.state).toBe('acknowledged');
    expect(q2.items.find((x) => x.id === refused.id)).toMatchObject({
      state: 'failed',
      failure: { code: 'session_interjection_rejected', detail: 'The run had already answered.' },
    });
    // A refused one cannot then be acknowledged.
    const flip = await w
      .asRun(t5.runId)
      .ack(refused.id, { payloadDigest: refused.payloadDigest, outcome: 'delivered' });
    expect(flip.status).toBe(409);
  });
});
