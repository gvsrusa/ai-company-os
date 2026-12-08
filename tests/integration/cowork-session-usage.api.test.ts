import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TurnEventPage, contextPercent, type TurnUsage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import {
  keyAttempt,
  keyGroup,
  readUsage,
  readyTask,
  reserve,
  runEvent,
  startTurn,
  usageWorld,
  type UsageWorld,
} from '../support/session-usage.js';

/**
 * Cowork 08c: observed context and cost of the active turn, projected from the authoritative
 * ledger. Real PostgreSQL (RLS as app_runtime), Keycloak tokens, Temporal and the Rust workflows
 * with a scripted model for one actual run (whose reservations the projection must equal).
 * The worker is then stopped, so later turns stay queued and the superuser writes the ledger
 * records a provider's outcomes leave (rate limit, key refusal, fallback, ambiguous, free route,
 * missing usage) exactly as the worker's definer functions would, plus a declared context limit.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
let worker: TestWorker | undefined;
const queue = `usage-${randomUUID()}`;
const CURSOR_KEY = 'test-only-cursor-key-0123456789abcdef';
const model = new ScriptedModel(() => ({
  content: 'Done.',
  promptTokens: 11,
  completionTokens: 7,
}));

const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];
const ledger = async (run: string) =>
  (
    await q<{
      settled: string;
      held: string;
      uncertain: string;
      n: string;
    }>(
      `SELECT coalesce(sum(settled_micros) FILTER (WHERE state='settled'),0) settled,
              coalesce(sum(reserved_micros) FILTER (WHERE state='held'),0) held,
              coalesce(sum(reserved_micros) FILTER (WHERE state='ambiguous'),0) uncertain,
              count(*) n
         FROM model_spend_reservations WHERE run_id = $1`,
      [run],
    )
  )[0]!;
const events = async (sid: string, tid: string, cursor?: string) =>
  TurnEventPage.parse(
    (
      await w.dave
        .get(
          `/v1/cowork-sessions/${sid}/turns/${tid}/events?${new URLSearchParams(cursor ? { cursor } : {})}`,
          w.h,
        )
        .expect(200)
    ).body,
  );
function sealed(scope: string, payload: object) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const tag = createHmac('sha256', CURSOR_KEY).update(`${scope}\n${body}`).digest('base64url');
  return `${body}.${tag}`;
}
const iso = (offsetSeconds: number) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: queue });
  w = await folderWorld(api, 'session-usage');
  u = await usageWorld(w);
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('Cowork 08c: an actual run', () => {
  it('reports exactly what the ledger holds, the same on every refresh', async () => {
    worker = await startTestWorker(db, queue, () => model);
    const task = await readyTask(w, db, w.p.analyticsProject, 'Summarize the funnel');
    const t = await startTurn(w.alice, w.h, u.ids.a!, task, u.agent);
    await waitForRun(w.alice, w.tenant, t.run, (r) => r.state === 'succeeded', 60_000);
    await worker.stop();
    worker = undefined;
    const first = await readUsage(w.dave, w.h, u.ids.a!, t.turn);
    const l = await ledger(t.run);
    expect(Number(l.n)).toBeGreaterThan(0);
    expect(first.result).toBe('observed');
    expect(first.turnState).toBe('completed');
    expect(first.totals).toMatchObject({
      settledMicros: Number(l.settled),
      heldMicros: Number(l.held),
      uncertainMicros: Number(l.uncertain),
    });
    expect(first.totals!.attempts.all).toBe(Number(l.n));
    // Every call was served by the route the scripted model answered on, with its own usage.
    expect(first.calls.length).toBe(Number(l.n));
    for (const c of first.calls) {
      expect(c).toMatchObject({
        servedRoute: 'test:scripted',
        fellBack: false,
        outcome: 'settled',
      });
      expect(c.contextTokens).toBe(11);
    }
    expect(first.totals!.inputTokens).toBe(11 * first.calls.length);
    expect(first.context).toMatchObject({ occupiedTokens: 11, limitTokens: null });
    expect(contextPercent(first.context)).toBeNull();
    // Refresh, and the stream's marker, agree with the snapshot.
    const again = await readUsage(w.alice, w.h, u.ids.a!, t.turn);
    expect(again).toEqual(first);
    expect((await events(u.ids.a!, t.turn)).usageWatermark).toBe(first.watermark);
  }, 120_000);
});

describe('Cowork 08c: provider outcomes from the ledger', () => {
  let t: { turn: string; run: string };
  let shown: TurnUsage;

  beforeAll(async () => {
    const task = await readyTask(w, db, w.p.analyticsProject, 'Chart the drop-off');
    t = await startTurn(w.alice, w.h, u.ids.a!, task, u.agent);
  });

  it('shows nothing observed before the first model call, without inventing zeros', async () => {
    const v = await readUsage(w.dave, w.h, u.ids.a!, t.turn);
    expect(v).toMatchObject({
      result: 'observed',
      calls: [],
      context: null,
      observedAt: null,
      currency: 'USD',
    });
    expect(v.totals).toMatchObject({ inputTokens: null, outputTokens: null });
    expect(v.totals!.attempts.all).toBe(0);
    expect(v.maximumChargeMicros).toBeGreaterThanOrEqual(0);
  });

  it('projects rate limit → key refusal → fallback, ambiguity, a free route and missing usage', async () => {
    const g = await keyGroup(db, t.run, u.ids.alice!, 'gw');
    const big = 'openai-compatible:gw:big';
    // Step 5: key 1 rate-limited (released), key 2 refused (nothing reserved), then the
    // fallback route served it. Written out of order on purpose.
    await reserve(db, t.run, {
      step: 5,
      route: 'test:scripted',
      state: 'settled',
      key: '5:1:2',
      reserved: 900,
      rates: [50, 100],
      tokens: [1200, 80],
      settled: 68,
      createdAt: iso(-50),
    });
    await reserve(db, t.run, {
      step: 5,
      route: big,
      state: 'released',
      key: '5:1:1:r1',
      reserved: 900,
      rates: [100, 200],
      createdAt: iso(-58),
    });
    await keyAttempt(db, t.run, g, {
      route: big,
      callKey: '5:1:1',
      sequence: 1,
      spendKey: '5:1:1:r1',
      disposition: 'rateLimited',
      httpStatus: 429,
      claimedAt: iso(-58),
    });
    await keyAttempt(db, t.run, g, {
      route: big,
      callKey: '5:1:1',
      sequence: 2,
      spendKey: null,
      disposition: 'refused',
      claimedAt: iso(-55),
    });
    await runEvent(db, t.run, 5, 'MODEL_REQUESTED', {
      route: big,
      window: {
        messagesSent: 4,
        messagesTotal: 6,
        bytesSent: 2048,
        bytesTotal: 4096,
        limitBytes: 524288,
      },
    });
    await runEvent(db, t.run, 6, 'MODEL_FALLBACK', {
      from: big,
      to: 'test:scripted',
      reason: '429',
    });
    // Step 13: the first call's answer was lost: its hold is kept.
    await reserve(db, t.run, {
      step: 13,
      route: big,
      state: 'ambiguous',
      key: '13:1:1',
      reserved: 700,
      rates: [100, 200],
      createdAt: iso(-40),
    });
    // Step 21: a free route that reported no usage.
    await reserve(db, t.run, {
      step: 21,
      route: 'ollama:qwen3:4b',
      state: 'settled',
      key: '21:1:1',
      reserved: 0,
      tokens: [null, null],
      settled: 0,
      createdAt: iso(-30),
    });
    // Step 29: authorized, not yet answered.
    await reserve(db, t.run, {
      step: 29,
      route: big,
      state: 'held',
      key: '29:1:1',
      reserved: 300,
      rates: [100, 200],
      createdAt: iso(-20),
    });

    const v = await readUsage(w.dave, w.h, u.ids.a!, t.turn);
    expect(v.calls.map((c) => c.callId)).toEqual(['5', '13', '21', '29']);
    const [c5, c13, c21, c29] = v.calls;
    expect(c5).toMatchObject({
      requestedRoute: big,
      servedRoute: 'test:scripted',
      fellBack: true,
      outcome: 'settled',
      contextTokens: 1200,
      window: { messagesSent: 4, messagesTotal: 6, bytesSent: 2048, bytesTotal: 4096 },
    });
    expect(
      c5!.attempts.map((a) => [a.sequence, a.route, a.reservation, a.disposition, a.httpStatus]),
    ).toEqual([
      [1, big, 'released', 'rateLimited', 429],
      [2, big, 'none', 'refused', null],
      [3, 'test:scripted', 'settled', null, null],
    ]);
    expect(c5!.attempts[0]).toMatchObject({
      heldMicros: 0,
      settledMicros: null,
      reservedMicros: 900,
    });
    expect(c5!.attempts[1]).toMatchObject({ reservedMicros: null, heldMicros: 0, free: null });
    expect(c13).toMatchObject({ outcome: 'uncertain', servedRoute: null, contextTokens: null });
    expect(c13!.attempts[0]).toMatchObject({
      reservation: 'ambiguous',
      heldMicros: 700,
      settledMicros: null,
      inputTokens: null,
    });
    expect(c21).toMatchObject({ outcome: 'settled', contextTokens: null });
    expect(c21!.attempts[0]).toMatchObject({
      free: true,
      settledMicros: 0,
      inputTokens: null,
      outputTokens: null,
    });
    expect(c29).toMatchObject({ outcome: 'pending' });
    expect(c29!.attempts[0]).toMatchObject({ heldMicros: 300, settledMicros: null });
    // Each reservation in one bucket; the rotated call is not counted twice.
    expect(v.totals).toEqual({
      settledMicros: 68,
      heldMicros: 300,
      uncertainMicros: 700,
      inputTokens: 1200,
      outputTokens: 80,
      unreportedCalls: 1,
      attempts: { settled: 2, held: 1, ambiguous: 1, released: 1, all: 5 },
    });
    const l = await ledger(t.run);
    expect([v.totals!.settledMicros, v.totals!.heldMicros, v.totals!.uncertainMicros]).toEqual([
      Number(l.settled),
      Number(l.held),
      Number(l.uncertain),
    ]);
    // The latest call with an observed context; the absent limit stays absent.
    expect(v.context).toMatchObject({
      callId: '5',
      route: 'test:scripted',
      occupiedTokens: 1200,
      limitTokens: null,
      limitSource: null,
    });
    // No credential reference is ever exposed.
    expect(JSON.stringify(v)).not.toMatch(/vault:|KEY_\d/);
    shown = v;
  });

  it('shows a declared context limit once one exists, with a new watermark', async () => {
    await db.su.query(
      `INSERT INTO model_capability_declarations (tenant_id, company_id, route, revision,
         input_modalities, reasoning_levels, context_limit_tokens, declared_by)
       VALUES ($1,$2,'test:scripted',1,ARRAY['text'],NULL,8000,$3)`,
      [w.tenant, w.p.company, u.ids.alice],
    );
    const v = await readUsage(w.dave, w.h, u.ids.a!, t.turn);
    expect(v.context).toMatchObject({ limitTokens: 8000, limitSource: 'declared' });
    expect(contextPercent(v.context)).toBe(15);
    expect(v.watermark).not.toBe(shown.watermark);
    expect(v.calls).toEqual(shown.calls);
    shown = v;
  });

  it('agrees on refresh, reconnect after duplicate events and an expired cursor', async () => {
    const first = await events(u.ids.a!, t.turn);
    expect(first.usageWatermark).toBe(shown.watermark);
    // The same cursor twice (a duplicate delivery): the same marker, the same snapshot.
    const mid = first.items.at(-2)?.sequence ?? 0;
    const scope = `cowork-turn-events:${w.tenant}:${u.ids.dave}:${u.ids.a}:${t.turn}`;
    const cursor = sealed(scope, { after: mid, at: Math.floor(Date.now() / 1000) });
    const [r1, r2] = [
      await events(u.ids.a!, t.turn, cursor),
      await events(u.ids.a!, t.turn, cursor),
    ];
    expect(r1.items).toEqual(r2.items);
    expect(r1.usageWatermark).toBe(shown.watermark);
    expect(r2.usageWatermark).toBe(shown.watermark);
    // An expired cursor carries no marker; the usage read is authorized afresh and unchanged.
    const old = sealed(scope, { after: 1, at: Math.floor(Date.now() / 1000) - 16 * 60 });
    const expired = await events(u.ids.a!, t.turn, old);
    expect(expired.result).toBe('cursorExpired');
    expect(expired.usageWatermark).toBeUndefined();
    expect(await readUsage(w.dave, w.h, u.ids.a!, t.turn)).toEqual(shown);
    expect(await readUsage(w.alice, w.h, u.ids.a!, t.turn)).toEqual(shown);
  });

  it('never lets stale or out-of-order telemetry move the context backwards', async () => {
    // Step 29 is answered now…
    await db.su.query(
      `UPDATE model_spend_reservations SET state='settled', prompt_tokens=2000, completion_tokens=10,
         settled_micros=202, resolved_at=now() WHERE attempt_key=$1`,
      [`${t.run}:29:1:1`],
    );
    // …and a late settlement of an earlier step arrives afterwards.
    await reserve(db, t.run, {
      step: 3,
      route: 'test:scripted',
      state: 'settled',
      key: '3:1:1',
      reserved: 100,
      rates: [50, 100],
      tokens: [9999, 1],
      settled: 500,
      createdAt: iso(0),
    });
    const v = await readUsage(w.dave, w.h, u.ids.a!, t.turn);
    expect(v.calls.map((c) => c.callId)).toEqual(['3', '5', '13', '21', '29']);
    expect(v.context).toMatchObject({ callId: '29', occupiedTokens: 2000, route: big() });
    expect(v.totals).toMatchObject({
      settledMicros: 68 + 202 + 500,
      heldMicros: 0,
      uncertainMicros: 700,
      inputTokens: 1200 + 2000 + 9999,
    });
    expect(v.watermark).not.toBe(shown.watermark);
    expect((await events(u.ids.a!, t.turn)).usageWatermark).toBe(v.watermark);
  });
});

function big() {
  return 'openai-compatible:gw:big';
}
