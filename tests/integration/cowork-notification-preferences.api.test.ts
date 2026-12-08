import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkNotificationPreferences,
  DeviceTestResult,
  PushDeliveryAction,
  PushDeliveryPage,
  PushPayload,
  PushSubscriptionList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import {
  readyTask,
  runEvent,
  startTurn,
  usageWorld,
  type UsageWorld,
} from '../support/session-usage.js';
import { ask, backend, digestOf, invocation, question } from '../support/command-decisions.js';
import { pushTestEnv, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';
import {
  actionPath,
  fireRoutine,
  prefsPath,
  pushRig,
  readPrefs,
  setPrefs,
  type PushRig,
} from '../support/cowork-notifications.js';

/**
 * Cowork 19d (ADR-0247): per-device choices for turn complete, needs input, tool permission and
 * routine events. Real PostgreSQL (RLS as app_runtime), Keycloak tokens, the real outbox relay
 * and push sender, and a scripted local push service whose received bodies are decrypted with
 * the browser keys. Turns end through the run-event projection (the event the worker writes),
 * questions and permission requests are created through the signed run API, and routine
 * occurrences are decided by the real scheduler job. Display on a real device is not observed
 * here (see the ADR's outstanding evidence).
 */
let db: TestDatabase;
let api: RustTestApi;
let push: PushReceiver;
let w: FolderWorld;
let u: UsageWorld;
let rig: PushRig;
let sid: string;
let company: string;
const sub: Record<string, string> = {};
let seq = 100;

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
/** The terminal event the worker writes; the 0222 projection ends the turn with it. */
const endTurn = (run: string) => runEvent(db, run, (seq += 1), 'RUN_COMPLETED', {});
const toolRevisionOf = async (turn: string) =>
  (
    await q<{ r: string }>(`SELECT tool_revision r FROM cowork_session_turns WHERE id = $1`, [turn])
  )[0]!.r;
const lastPayload = (name: string) => {
  const hits = rig.hits(name);
  return PushPayload.parse(rig.keys[name]!.decrypt(hits[hits.length - 1]!.body));
};
const action = async (who = w.alice, s = sub.a1!, delivery: string) => {
  const r = await who.get(actionPath(s, delivery), w.h);
  return { status: r.status, body: r.status === 200 ? PushDeliveryAction.parse(r.body) : r.body };
};
const history = async (s: string) =>
  PushDeliveryPage.parse(
    (await w.alice.get(`/v1/me/push-subscriptions/${s}/deliveries`, w.h).expect(200)).body,
  ).items;
const allOff = {
  turnComplete: false,
  needsInput: false,
  toolPermission: false,
  routineEvent: false,
};

beforeAll(async () => {
  push = await startPushReceiver();
  const env = pushTestEnv();
  db = await createTestDatabase();
  api = await startRustApi(db, { env });
  w = await folderWorld(api, 'cowork-notify');
  u = await usageWorld(w);
  sid = u.ids.a!;
  company = w.p.company;
  rig = pushRig(db, push, env);
  sub.a1 = await rig.device(w.alice, w.h, 'a1');
  sub.a2 = await rig.device(w.alice, w.h, 'a2');
  sub.d1 = await rig.device(w.dave, w.h, 'd1');
  await rig.drain();
}, 240_000);

afterAll(async () => {
  await api?.close();
  await push?.close();
  await db?.drop();
});

describe('Cowork 19d: choices per device', () => {
  it('starts with every class off, apart from kinds, the sender and the pause', async () => {
    const p = await readPrefs(w.alice, w.h, sub.a1!);
    expect(p).toMatchObject({
      subscriptionId: sub.a1,
      ...allOff,
      revision: 0,
      senderAvailable: true,
      pausedUntil: null,
      lastTest: null,
    });
    const list = PushSubscriptionList.parse(
      (await w.alice.get('/v1/me/push-subscriptions', w.h).expect(200)).body,
    );
    expect(list.items.find((d) => d.id === sub.a1)!.kinds).toEqual(['approval']);
  });

  it('a turn ending with every class off plans nothing; the turn stays in the app', async () => {
    const x = await freshTurn('Quiet turn');
    await endTurn(x.run);
    await rig.settle();
    for (const s of [sub.a1!, sub.a2!, sub.d1!]) expect(await rig.deliveries(s)).toEqual([]);
    const turn = await w.alice.get(`/v1/cowork-sessions/${sid}/turns/${x.turn}`, w.h).expect(200);
    expect(turn.body.state ?? turn.body.turn?.state).toBe('completed');
  });

  it('saves at the expected revision, refuses a stale edit and replays an identical save', async () => {
    const saved = await w.alice
      .put(prefsPath(sub.a1!), { expectedRevision: 0, ...allOff, turnComplete: true }, w.h)
      .expect(200);
    expect(CoworkNotificationPreferences.parse(saved.body)).toMatchObject({
      turnComplete: true,
      revision: 1,
    });
    expect(saved.headers.etag).toBe('"1"');
    const stale = await w.alice.put(
      prefsPath(sub.a1!),
      { expectedRevision: 0, ...allOff, needsInput: true },
      w.h,
    );
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('precondition_failed');
    expect(stale.headers.etag).toBe('"1"');
    const replay = await w.alice
      .put(prefsPath(sub.a1!), { expectedRevision: 0, ...allOff, turnComplete: true }, w.h)
      .expect(200);
    expect(replay.body.revision).toBe(1);
    // Two concurrent edits from the same revision: exactly one wins.
    const [x, y] = await Promise.all([
      w.alice.put(
        prefsPath(sub.a1!),
        { expectedRevision: 1, ...allOff, turnComplete: true, needsInput: true },
        w.h,
      ),
      w.alice.put(
        prefsPath(sub.a1!),
        { expectedRevision: 1, ...allOff, turnComplete: true, routineEvent: true },
        w.h,
      ),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 412]);
    expect((await readPrefs(w.alice, w.h, sub.a1!)).revision).toBe(2);
    await setPrefs(w.alice, w.h, sub.a1!, { ...allOff, turnComplete: true });
    // The other browser of the same person is untouched.
    expect(await readPrefs(w.alice, w.h, sub.a2!)).toMatchObject({ ...allOff, revision: 0 });
  });
});

describe('Cowork 19d: turn complete', () => {
  it('alerts the starter once per enabled device with a minimum-disclosure payload', async () => {
    await setPrefs(w.dave, w.h, sub.d1!, { turnComplete: true });
    const before = rig.hits('a1').length;
    const title = `SENTINEL-TASK-${randomUUID()}`;
    const x = await freshTurn(title);
    await endTurn(x.run);
    await rig.settle();
    const [d] = await rig.deliveries(sub.a1!);
    expect(d).toMatchObject({
      kind: 'turn_complete',
      episode: `turn_complete:${x.turn}`,
      status: 'sent',
      attempts: 1,
    });
    expect(await rig.deliveries(sub.a2!)).toEqual([]); // the class is off on Alice's other browser
    expect(await rig.deliveries(sub.d1!)).toEqual([]); // Dave did not start the turn
    expect(rig.hits('a1')).toHaveLength(before + 1);
    const payload = lastPayload('a1');
    expect(payload.url).toBe(`/t/${w.tenant}/notifications/${sub.a1}/open/${d!.id}`);
    expect(payload.tag).toMatch(/^aicos-[0-9a-f]{24}$/);
    expect(payload.body).toMatch(/^A Cowork turn you started has ended in .+\.$/);
    const raw = JSON.stringify(payload);
    for (const secret of [title, x.turn, x.run, sid, 'Funnel', 'Alice', 'Ada'])
      expect(raw).not.toContain(secret);

    // A replayed signal (the relay redelivering, or a duplicate) plans and sends nothing more.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id,
         aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
         FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'CoworkTurnEnded'`,
      [x.turn],
    );
    await rig.settle();
    expect(await rig.deliveries(sub.a1!)).toHaveLength(1);
    expect(rig.hits('a1')).toHaveLength(before + 1);

    // The click resolves for the subscriber only, to the exact turn.
    const open = await action(w.alice, sub.a1!, d!.id);
    expect(open.body).toMatchObject({
      state: 'open',
      kind: 'turn_complete',
      path: `/t/${w.tenant}/c/${company}/cowork/sessions/${sid}#turn-${x.turn}`,
    });
    expect((await action(w.dave, sub.a1!, d!.id)).status).toBe(404);
    expect((await action(w.dave, sub.d1!, d!.id)).status).toBe(404);
    const history = PushDeliveryPage.parse(
      (await w.alice.get(`/v1/me/push-subscriptions/${sub.a1}/deliveries`, w.h).expect(200)).body,
    );
    expect(history.items[0]).toMatchObject({ kind: 'turn_complete', state: 'accepted' });
  });
});

describe('Cowork 19d: needs input and tool permission', () => {
  it('alerts deciders only, hides the prompt and ends once answered', async () => {
    await setPrefs(w.alice, w.h, sub.a1!, { needsInput: true });
    await setPrefs(w.dave, w.h, sub.d1!, { needsInput: true });
    const x = await freshTurn('Ask something');
    const b = backend(api, w.tenant, x.run);
    const prompt = `SENTINEL-PROMPT-${randomUUID()}`;
    const asked = await ask(b, question({ prompt }));
    await rig.settle();
    const d = (await rig.deliveries(sub.a1!)).find((r) => r.kind === 'needs_input')!;
    expect(d).toMatchObject({ episode: `needs_input:${asked.id}`, status: 'sent' });
    // Dave participates without decision authority: never planned.
    expect((await rig.deliveries(sub.d1!)).filter((r) => r.kind === 'needs_input')).toEqual([]);
    const raw = JSON.stringify(lastPayload('a1'));
    for (const secret of [prompt, 'Europe', asked.id, x.turn]) expect(raw).not.toContain(secret);
    expect(lastPayload('a1').body).toMatch(/waiting for your answer/);
    expect((await action(w.alice, sub.a1!, d.id)).body).toMatchObject({
      state: 'open',
      path: `/t/${w.tenant}/c/${company}/cowork/sessions/${sid}#q-${asked.id}`,
    });
    await w.alice
      .post(
        `/v1/cowork-sessions/${sid}/turns/${x.turn}/questions/${asked.id}/answer`,
        { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest, optionIds: ['eu'] },
        w.h,
      )
      .expect(201);
    expect((await action(w.alice, sub.a1!, d.id)).body).toMatchObject({
      state: 'ended',
      path: null,
    });
  });

  it('a question answered between planning and sending is skipped as moved work', async () => {
    const x = await freshTurn('Answered quickly');
    const b = backend(api, w.tenant, x.run);
    const asked = await ask(b, question());
    await rig.drain();
    const before = rig.hits('a1').length;
    await w.alice
      .post(
        `/v1/cowork-sessions/${sid}/turns/${x.turn}/questions/${asked.id}/decline`,
        { clientDecisionId: randomUUID(), requestDigest: asked.requestDigest },
        w.h,
      )
      .expect(201);
    await rig.send();
    expect(rig.hits('a1')).toHaveLength(before);
    const d = (await rig.deliveries(sub.a1!)).find((r) => r.episode === `needs_input:${asked.id}`)!;
    expect(d.status).toBe('skipped');
    expect((await history(sub.a1!)).find((h) => h.id === d.id)!.state).toBe('skipped_work_moved');
  });

  it('alerts a manager too, hides the tool and its arguments, and ends on lost access', async () => {
    const rev = (
      await q<{ r: number }>(`SELECT metadata_revision r FROM cowork_sessions WHERE id = $1`, [sid])
    )[0]!.r;
    await w.alice
      .put(
        `/v1/cowork-sessions/${sid}/participants/${u.ids.dave}`,
        { canManage: true },
        { ...w.h, 'If-Match': `"${rev}"` },
      )
      .expect(200);
    await setPrefs(w.alice, w.h, sub.a1!, { toolPermission: true });
    await setPrefs(w.dave, w.h, sub.d1!, { toolPermission: true });
    const x = await freshTurn('Needs a tool');
    const b = backend(api, w.tenant, x.run);
    const args = { taskId: randomUUID(), note: `SENTINEL-ARG-${randomUUID()}` };
    const inv = await ask(
      b,
      invocation(await toolRevisionOf(x.turn), {
        argumentsRedacted: args,
        argumentsDigest: digestOf(args),
      }),
    );
    await rig.settle();
    const da = (await rig.deliveries(sub.a1!)).find((r) => r.kind === 'tool_permission')!;
    const dd = (await rig.deliveries(sub.d1!)).find((r) => r.kind === 'tool_permission')!;
    expect(da).toMatchObject({ episode: `tool_permission:${inv.id}`, status: 'sent' });
    expect(dd).toMatchObject({ episode: `tool_permission:${inv.id}`, status: 'sent' });
    for (const name of ['a1', 'd1']) {
      const raw = JSON.stringify(lastPayload(name));
      for (const secret of [args.note, args.taskId, 'task_details', 'This project'])
        expect(raw).not.toContain(secret);
    }
    expect((await action(w.dave, sub.d1!, dd.id)).body).toMatchObject({
      state: 'open',
      path: `/t/${w.tenant}/c/${company}/cowork/sessions/${sid}#inv-${inv.id}`,
    });
    // Dave loses the session between delivery and click: the link ends for him only.
    const rev2 = (
      await q<{ r: number }>(`SELECT metadata_revision r FROM cowork_sessions WHERE id = $1`, [sid])
    )[0]!.r;
    await w.alice
      .delete(`/v1/cowork-sessions/${sid}/participants/${u.ids.dave}`, {
        ...w.h,
        'If-Match': `"${rev2}"`,
      })
      .expect((r) => expect([200, 204]).toContain(r.status));
    expect((await action(w.dave, sub.d1!, dd.id)).body).toMatchObject({ state: 'ended' });
    expect((await action(w.alice, sub.a1!, da.id)).body).toMatchObject({ state: 'open' });
  });
});

describe('Cowork 19d: every attempt rechecks', () => {
  it('a class muted after planning is skipped as turned off', async () => {
    await setPrefs(w.alice, w.h, sub.a1!, { ...allOff, turnComplete: true });
    const x = await freshTurn('Muted later');
    await endTurn(x.run);
    await rig.drain();
    await setPrefs(w.alice, w.h, sub.a1!, { turnComplete: false });
    const before = rig.hits('a1').length;
    await rig.send();
    expect(rig.hits('a1')).toHaveLength(before);
    const d = (await rig.deliveries(sub.a1!)).find((r) => r.episode === `turn_complete:${x.turn}`)!;
    expect(d).toMatchObject({ status: 'skipped', reason: 'kind turned off' });
    expect((await history(sub.a1!)).find((h) => h.id === d.id)!.state).toBe('skipped_kind_off');
    // The turn itself is unaffected.
    await w.alice.get(`/v1/cowork-sessions/${sid}/turns/${x.turn}`, w.h).expect(200);
    await setPrefs(w.alice, w.h, sub.a1!, { turnComplete: true });
  });

  it('a paused device and a missing sender are recorded apart from a mute', async () => {
    await w.alice
      .put(
        `/v1/me/push-subscriptions/${sub.a1}/pause`,
        { until: new Date(Date.now() + 3_600_000).toISOString() },
        w.h,
      )
      .expect(200);
    expect((await readPrefs(w.alice, w.h, sub.a1!)).pausedUntil).not.toBeNull();
    const x = await freshTurn('While paused');
    await endTurn(x.run);
    await rig.settle();
    const paused = (await rig.deliveries(sub.a1!)).find(
      (r) => r.episode === `turn_complete:${x.turn}`,
    )!;
    expect(paused).toMatchObject({ status: 'skipped', reason: 'device paused' });
    await w.alice.delete(`/v1/me/push-subscriptions/${sub.a1}/pause`, w.h).expect(200);

    const y = await freshTurn('No sender');
    await endTurn(y.run);
    await rig.drain();
    await rig.send({}); // a sender without VAPID keys
    const none = (await rig.deliveries(sub.a1!)).find(
      (r) => r.episode === `turn_complete:${y.turn}`,
    )!;
    expect(none).toMatchObject({ status: 'skipped', reason: 'push is not configured' });
    expect((await history(sub.a1!)).find((h) => h.id === none.id)!.state).toBe(
      'skipped_not_configured',
    );
  });

  it('a retry rechecks the class; an uncertain send is never repeated', async () => {
    push.respond('a1', { status: 503, headers: { 'retry-after': '600' } });
    const x = await freshTurn('Retry then mute');
    await endTurn(x.run);
    await rig.settle();
    const pending = (await rig.deliveries(sub.a1!)).find(
      (r) => r.episode === `turn_complete:${x.turn}`,
    )!;
    expect(pending).toMatchObject({ status: 'pending', attempts: 1 });
    await db.su.query(
      `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE id = $1`,
      [pending.id],
    );
    await setPrefs(w.alice, w.h, sub.a1!, { turnComplete: false });
    const before = rig.hits('a1').length;
    await rig.send();
    expect(rig.hits('a1')).toHaveLength(before);
    expect((await rig.deliveries(sub.a1!)).find((r) => r.id === pending.id)).toMatchObject({
      status: 'skipped',
      reason: 'kind turned off',
      attempts: 1,
    });
    await setPrefs(w.alice, w.h, sub.a1!, { turnComplete: true });

    push.respond('a1', 'drop');
    const y = await freshTurn('Uncertain');
    await endTurn(y.run);
    await rig.settle();
    const unsure = (await rig.deliveries(sub.a1!)).find(
      (r) => r.episode === `turn_complete:${y.turn}`,
    )!;
    expect(unsure).toMatchObject({ status: 'failed', attempts: 1 });
    const after = rig.hits('a1').length;
    await rig.settle();
    expect(rig.hits('a1')).toHaveLength(after);
    expect((await history(sub.a1!)).find((h) => h.id === unsure.id)!.state).toBe(
      'network_uncertain',
    );
  });

  it('a browser removed after planning receives nothing', async () => {
    const gone = await rig.device(w.alice, w.h, 'a3');
    await setPrefs(w.alice, w.h, gone, { turnComplete: true });
    const x = await freshTurn('Removed device');
    await endTurn(x.run);
    await rig.drain();
    expect(await rig.deliveries(gone)).toHaveLength(1);
    await w.alice.delete(`/v1/me/push-subscriptions/${gone}`, w.h).expect(204);
    await rig.send();
    expect(rig.hits('a3')).toEqual([]);
    expect(await rig.deliveries(gone)).toEqual([]);
  });
});

describe('Cowork 19d: routine events', () => {
  it('alerts the sponsor once per decided occurrence, naming no routine', async () => {
    await setPrefs(w.alice, w.h, sub.a1!, { routineEvent: true });
    await setPrefs(w.dave, w.h, sub.d1!, { routineEvent: true });
    const title = `SENTINEL-ROUTINE-${randomUUID().slice(0, 8)}`;
    const { routine, occurrence } = await fireRoutine(w, db, u.agent, title);
    expect(['fired', 'skipped', 'denied', 'expired']).toContain(occurrence.state);
    await rig.settle();
    const d = (await rig.deliveries(sub.a1!)).find((r) => r.kind === 'routine_event')!;
    expect(d).toMatchObject({
      episode: `routine_event:${occurrence.id}:${occurrence.state}`,
      status: 'sent',
    });
    expect((await rig.deliveries(sub.d1!)).filter((r) => r.kind === 'routine_event')).toEqual([]);
    const raw = JSON.stringify(lastPayload('a1'));
    for (const secret of [title, routine.id, occurrence.id]) expect(raw).not.toContain(secret);
    expect((await action(w.alice, sub.a1!, d.id)).body).toMatchObject({
      state: 'open',
      path: `/t/${w.tenant}/c/${company}/routines/${routine.id}#routine-occurrence`,
    });
  });
});

describe('Cowork 19d: device test', () => {
  it('sends one generic test, records its outcome and is bounded', async () => {
    const first = await w.alice.post(`${prefsPath(sub.a2!)}/test`, {}, w.h);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(DeviceTestResult.parse(first.body)).toMatchObject({
      outcome: 'accepted',
      httpStatus: 201,
    });
    const payload = lastPayload('a2');
    expect(payload).toMatchObject({
      tag: 'aicos-device-test',
      url: `/t/${w.tenant}/notifications/${sub.a2}`,
    });
    expect((await readPrefs(w.alice, w.h, sub.a2!)).lastTest).toMatchObject({
      outcome: 'accepted',
    });
    // The classes are untouched by a test.
    expect(await readPrefs(w.alice, w.h, sub.a2!)).toMatchObject({ ...allOff, revision: 0 });
    const again = await w.alice.post(`${prefsPath(sub.a2!)}/test`, {}, w.h);
    expect(again.status).toBe(429);
    expect(again.body.code).toBe('rate_limited');
    expect(rig.hits('a2')).toHaveLength(1);
  });

  it('reports a paused browser without sending and refuses another person’s browser', async () => {
    await w.dave
      .put(
        `/v1/me/push-subscriptions/${sub.d1}/pause`,
        { until: new Date(Date.now() + 3_600_000).toISOString() },
        w.h,
      )
      .expect(200);
    const before = rig.hits('d1').length;
    const r = await w.dave.post(`${prefsPath(sub.d1!)}/test`, {}, w.h).expect(200);
    expect(DeviceTestResult.parse(r.body)).toMatchObject({
      outcome: 'device_paused',
      httpStatus: null,
    });
    expect(rig.hits('d1')).toHaveLength(before);
    expect((await w.alice.post(`${prefsPath(sub.d1!)}/test`, {}, w.h)).status).toBe(404);
  });
});
