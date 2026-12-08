import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OneShotRoutine } from '@aicos/contracts';
import { OneShotRoutineList } from '@aicos/contracts';
import { routineWorld, utcMinute, type RoutineWorld } from '../support/routines.js';
import { startNative, stopNative } from '../support/native-api.js';

/**
 * Cowork 19a (ADR-0231): one approved local-time trigger produces at most one task and one
 * intended run; its record shows who authorized it, when it was due, whether it fired and what
 * is reserved or settled; a missed, denied or expired occurrence has an inspectable disposition.
 * Real PostgreSQL (RLS as app_runtime), Keycloak tokens and Temporal (no worker listens, so a
 * fired run stays queued/admitted). The scheduler is the real `aicos-api fire-routines` job.
 */
let w: RoutineWorld;

const occ = async (routine: string) =>
  (
    await w.q<{
      id: string;
      state: string;
      task_id: string | null;
      run_id: string | null;
      claim_count: number;
      late: boolean;
      reason_code: string | null;
    }>(
      `SELECT id, state, task_id, run_id, claim_count, late, reason_code
         FROM routine_occurrences WHERE routine_id = $1`,
      [routine],
    )
  )[0]!;
const tasksOf = async (occurrence: string) =>
  w.q<{ id: string; source: string; state: string; description: string }>(
    `SELECT id, source, state, description FROM tasks WHERE source_ref = $1`,
    [`routine-occurrence:${occurrence}`],
  );
const runsOf = async (task: string) =>
  w.q<{ id: string; initiated_by: string }>(
    `SELECT id, initiated_by FROM agent_runs WHERE task_id = $1`,
    [task],
  );
const admission = async (run: string) =>
  (
    await w.q<{ state: string; reason: string | null; bound: string | null; attended: boolean }>(
      `SELECT state, reason, bound, attended FROM admission_requests WHERE run_id = $1`,
      [run],
    )
  )[0];
const spend = async (run: string) =>
  w.q<{ reserved_micros: string; state: string }>(
    `SELECT s.reserved_micros, s.state FROM admission_reservations s
       JOIN admission_requests q ON q.id = s.request_id
      WHERE q.run_id = $1 AND s.resource_kind = 'spend'`,
    [run],
  );
const cancel = (routine: OneShotRoutine, who = w.alice) =>
  who.post(`/v1/routines/${routine.id}/cancel`, {}, { ...w.h, 'If-Match': `"${routine.version}"` });
const limits = (per: number, rolling: number, version: number) =>
  w.alice
    .put(
      `/v1/companies/${w.p.company}/admission-limits`,
      {
        perOccurrenceMicros: per,
        rolling24hMicros: rolling,
        expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
      { ...w.h, 'If-Match': `"${version}"` },
    )
    .expect(200);

beforeAll(async () => {
  w = await routineWorld('oneshot-routines');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 19a: preview and approval', () => {
  it('previews the exact terms in local time and UTC with a $0 default, then approves them', async () => {
    const t = w.terms();
    const shown = await w.preview(w.alice, t);
    expect(shown.terms).toMatchObject({
      title: t.title,
      instruction: t.instruction,
      spendLimitMicros: 0,
      missedTrigger: 'skip',
      context: { kind: 'fresh' },
    });
    expect(shown.schedule).toMatchObject({
      timeZone: 'UTC',
      ambiguous: false,
      utcOffsetSeconds: 0,
      dueAt: `${t.localTime}:00.000Z`,
    });
    expect(shown.sponsor).toEqual({ userId: w.ids.alice, role: 'owner' });
    expect(shown.employee).toMatchObject({ id: w.agent, name: 'Digest writer', status: 'active' });
    expect(shown.route).toMatchObject({
      modelRoutes: ['test:scripted'],
      location: 'hosted',
      workerPool: null,
    });
    expect(shown.reasoning).toEqual({ applied: 'provider_default', supportedLevels: null });
    expect(shown.spend).toMatchObject({
      requestedMicros: 0,
      maximumMicros: 0,
      basis: 'none_requested',
      ownerApprovalRequired: false,
    });
    expect(shown.basis).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(shown.canApprove).toBe(true);
    // Previewing writes nothing.
    expect(await w.q(`SELECT 1 FROM routines`)).toEqual([]);

    const r = await w.approve(w.alice);
    expect(r).toMatchObject({
      authority: 'enabled',
      disposition: 'scheduled',
      sponsor: { userId: w.ids.alice, role: 'owner' },
      spendLimitMicros: 0,
      taskId: null,
      runId: null,
    });
    expect(r.occurrence).toMatchObject({
      state: 'scheduled',
      attempts: 0,
      dueAt: r.schedule.dueAt,
    });
    expect(r.history.map((e) => [e.kind, e.actorType, e.actorId])).toEqual([
      ['approved', 'human', w.ids.alice],
    ]);
    expect(r.approvedPreview.basis).toBe(r.previewBasis);
    const list = OneShotRoutineList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/routines`, w.h).expect(200)).body,
    );
    expect(list.items.map((i) => i.id)).toContain(r.id);
    // Leave nothing due for the scheduler tests below.
    await cancel(r).expect(200);
  });

  it('makes a DST fold explicit and refuses a time the clocks skip', async () => {
    const fold = {
      localTime: '2027-11-07T01:30',
      timeZone: 'America/New_York',
      expiresAt: '2027-11-07T08:00:00Z',
    };
    const shown = await w.preview(w.alice, fold);
    expect(shown.schedule.ambiguous).toBe(true);
    expect(shown.schedule.candidates).toEqual([
      { fold: 'earlier', dueAt: '2027-11-07T05:30:00.000Z', utcOffsetSeconds: -14400 },
      { fold: 'later', dueAt: '2027-11-07T06:30:00.000Z', utcOffsetSeconds: -18000 },
    ]);
    expect(shown.basis).toBeNull();
    expect(shown.canApprove).toBe(false);
    const unresolved = await w.alice
      .post(
        `/v1/companies/${w.p.company}/routines`,
        { ...w.terms(fold), previewBasis: `sha256:${'0'.repeat(64)}` },
        w.h,
      )
      .expect(422);
    expect(unresolved.body.code).toBe('routine_time_ambiguous');
    const later = await w.approve(w.alice, { ...fold, fold: 'later' });
    expect(later.schedule).toMatchObject({
      dueAt: '2027-11-07T06:30:00.000Z',
      fold: 'later',
      utcOffsetSeconds: -18000,
      localTime: '2027-11-07T01:30',
      timeZone: 'America/New_York',
    });
    await cancel(later).expect(200);

    const gap = await w.alice
      .post(
        `/v1/companies/${w.p.company}/routines/preview`,
        w.terms({
          localTime: '2027-03-14T02:30',
          timeZone: 'America/New_York',
          expiresAt: '2027-03-14T09:00:00Z',
        }),
        w.h,
      )
      .expect(422);
    expect(gap.body.code).toBe('routine_time_nonexistent');
    const unknown = await w.alice
      .post(
        `/v1/companies/${w.p.company}/routines/preview`,
        w.terms({ timeZone: 'Mars/Olympus' }),
        w.h,
      )
      .expect(400);
    expect(JSON.stringify(unknown.body)).toContain('timeZone');
  });

  it('refuses a stale preview: what would run changed before approval', async () => {
    const t = w.terms();
    const shown = await w.preview(w.alice, t);
    // The owner authorizes unattended spend for the company: the preview's facts change.
    await limits(1_000_000, 1_000_000, 0);
    const stale = await w.alice
      .post(`/v1/companies/${w.p.company}/routines`, { ...t, previewBasis: shown.basis }, w.h)
      .expect(412);
    expect(stale.body.code).toBe('routine_preview_stale');
    expect(await w.q(`SELECT 1 FROM routines WHERE state = 'enabled'`)).toEqual([]);
  });

  it('only an owner approves positive spend, and the maximum is shown before approval', async () => {
    const paid = await w.preview(w.alice, { spendLimitMicros: 1_000_000 });
    expect(paid.spend).toMatchObject({
      requestedMicros: 1_000_000,
      maximumMicros: 1_000_000,
      basis: 'authorized',
      ownerApprovalRequired: true,
      companyAuthorization: { perOccurrenceMicros: 1_000_000, rolling24hMicros: 1_000_000 },
    });
    const asMember = await w.preview(w.dave, { spendLimitMicros: 500_000 });
    expect(asMember.canApprove).toBe(false);
    const refused = await w.dave
      .post(
        `/v1/companies/${w.p.company}/routines`,
        { ...w.terms({ spendLimitMicros: 500_000 }), previewBasis: asMember.basis },
        w.h,
      )
      .expect(403);
    expect(refused.body.code).toBe('routine_owner_required');
  });
});

describe('Cowork 19a: firing one occurrence', () => {
  it('fires a $0 occurrence once into one task and one unattended run with no paid envelope', async () => {
    const r = await w.approve(w.dave);
    await w.shift(r.id, 4);
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    const o = await occ(r.id);
    expect(o).toMatchObject({ state: 'fired', claim_count: 1, late: false });
    const tasks = await tasksOf(o.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      source: 'routine',
      state: 'running',
      description: r.instruction,
    });
    const runs = await runsOf(tasks[0]!.id);
    expect(runs.map((x) => x.id)).toEqual([o.run_id]);
    // Unattended (the service principal created the dispatch) and unpaid despite the company's
    // $1 authorization: the routine's $0 bound wins and nothing is held for budget.
    expect(await admission(o.run_id!)).toMatchObject({
      attended: false,
      bound: 'unauthorized',
      state: 'admitted',
    });
    expect((await spend(o.run_id!)).every((s) => s.reserved_micros === '0')).toBe(true);

    const record = await w.read(w.alice, r.id);
    expect(record).toMatchObject({ authority: 'consumed', taskId: o.task_id, runId: o.run_id });
    expect(['queued', 'running']).toContain(record.disposition);
    expect(record.occurrence).toMatchObject({ state: 'fired', taskId: o.task_id, runId: o.run_id });
    expect(record.occurrence?.admission?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(record.history.map((e) => e.kind)).toEqual(['approved', 'fired']);
    expect(record.sponsor.userId).toBe(w.ids.dave);
    expect(record.viewer.canCancel).toBe(false);

    // Replay: nothing more is claimed, created, sent or reserved.
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(o.id)).toHaveLength(1);
    expect(await runsOf(tasks[0]!.id)).toHaveLength(1);
    const requests = await w.q(`SELECT 1 FROM admission_requests WHERE run_id = $1`, [o.run_id]);
    expect(requests).toHaveLength(1);
    const dispatches = await w.q(`SELECT state FROM run_dispatches WHERE run_id = $1`, [o.run_id]);
    expect(dispatches).toHaveLength(1);
    // The one-shot is consumed: it cannot be cancelled afterwards.
    const late = await cancel(record).expect(409);
    expect(late.body.code).toBe('routine_not_cancellable');
  });

  it('two schedulers decide one occurrence once', async () => {
    const r = await w.approve(w.alice);
    await w.shift(r.id, 4);
    const passes = await Promise.all([w.fire(), w.fire()]);
    expect(passes.reduce((n, p) => n + (p.fired ?? 0), 0)).toBe(1);
    const o = await occ(r.id);
    expect(o.state).toBe('fired');
    expect(await tasksOf(o.id)).toHaveLength(1);
  });

  it('recovers the same occurrence after a scheduler died holding its lease', async () => {
    const r = await w.approve(w.alice);
    await w.shift(r.id, 4);
    // A scheduler leases it and dies before its transaction commits: no task, only the lease.
    await w.q(`SELECT * FROM auth.claim_routine_occurrences(10, 600)`);
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf((await occ(r.id)).id)).toHaveLength(0);
    // The lease lapses; the next pass recovers the same occurrence and fires it once.
    await w.q(
      `UPDATE routine_occurrences SET claimed_until = now() - interval '1 second' WHERE routine_id = $1`,
      [r.id],
    );
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    const o = await occ(r.id);
    expect(o).toMatchObject({ state: 'fired', claim_count: 2 });
    expect(await tasksOf(o.id)).toHaveLength(1);
    expect((await w.read(w.alice, r.id)).occurrence?.attempts).toBe(2);
  });

  it('a cancellation racing the firing wins or loses whole', async () => {
    const r = await w.approve(w.alice);
    await w.shift(r.id, 4);
    const [cancelled, pass] = await Promise.all([cancel(r).then((res) => res.status), w.fire()]);
    const o = await occ(r.id);
    if (cancelled === 200) {
      expect(pass.fired ?? 0).toBe(0);
      expect(o.state).toBe('cancelled');
      expect(await tasksOf(o.id)).toHaveLength(0);
    } else {
      expect(cancelled).toBe(409);
      expect(pass.fired).toBe(1);
      expect(o.state).toBe('fired');
      expect(await tasksOf(o.id)).toHaveLength(1);
    }
  });

  it('skips a missed occurrence by default, and fires the one approved catch-up late', async () => {
    const skip = await w.approve(w.alice);
    const catchUp = await w.approve(w.alice, { missedTrigger: 'catch_up_once' });
    await w.shift(skip.id, 30);
    await w.shift(catchUp.id, 30);
    expect(await w.fire()).toMatchObject({ claimed: 2, fired: 1, skipped: 1 });
    const skipped = await w.read(w.alice, skip.id);
    expect(skipped).toMatchObject({ authority: 'ended', disposition: 'skipped', taskId: null });
    expect(skipped.occurrence).toMatchObject({ reasonCode: 'missed' });
    expect(skipped.history.map((e) => e.kind)).toEqual(['approved', 'skipped']);
    expect(await tasksOf(skipped.occurrence!.id)).toHaveLength(0);
    const caught = await w.read(w.alice, catchUp.id);
    expect(caught).toMatchObject({ authority: 'consumed' });
    expect(caught.occurrence).toMatchObject({ state: 'fired', late: true });
    // The catch-up is the original occurrence with the original terms.
    expect(caught.occurrence?.dueAt).toBe(caught.schedule.dueAt);
    expect(caught.history.at(-1)).toMatchObject({ kind: 'fired', reasonCode: 'catch_up' });
  });

  it('expires an occurrence whose approval lapsed before it could fire', async () => {
    const localTime = utcMinute(new Date(Date.now() + 3 * 60_000));
    const r = await w.approve(w.alice, {
      localTime,
      expiresAt: new Date(Date.parse(`${localTime}:00Z`) + 5 * 60_000).toISOString(),
    });
    await w.shift(r.id, 120);
    expect(await w.fire()).toMatchObject({ expired: 1 });
    const record = await w.read(w.alice, r.id);
    expect(record).toMatchObject({ authority: 'ended', disposition: 'expired' });
    expect(record.occurrence).toMatchObject({ reasonCode: 'authority_expired', taskId: null });
  });

  it('denies the occurrence when its sponsor was suspended after approving', async () => {
    const r = await w.approve(w.dave);
    const version = async () =>
      (
        await w.q<{ version: number }>(
          `SELECT version FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
          [w.tenant, w.ids.dave],
        )
      )[0]!.version;
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
    await w.shift(r.id, 4);
    expect(await w.fire()).toMatchObject({ denied: 1 });
    const record = await w.read(w.alice, r.id);
    expect(record).toMatchObject({ authority: 'ended', disposition: 'denied' });
    expect(record.occurrence?.reasonCode).toBe('sponsor_inactive');
    expect(await tasksOf(record.occurrence!.id)).toHaveLength(0);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
  });

  it('waits out a fleet stop without effects, recording it once, then fires', async () => {
    const r = await w.approve(w.alice);
    await w.shift(r.id, 4);
    await w.q(`SELECT ops.fleet_stop('routine test', 'tester')`);
    try {
      expect(await w.fire()).toMatchObject({ claimed: 1, deferred: 1 });
      expect(await w.fire()).toMatchObject({ claimed: 1, deferred: 1 });
      expect((await occ(r.id)).state).toBe('scheduled');
    } finally {
      await w.q(`SELECT ops.fleet_resume('routine test', 'tester')`);
    }
    expect(await w.fire()).toMatchObject({ fired: 1 });
    const record = await w.read(w.alice, r.id);
    expect(record.history.map((e) => e.kind)).toEqual(['approved', 'deferred', 'fired']);
  });

  it('competing paid occurrences share the last rolling allowance: one admitted, one held', async () => {
    const lim = await w.alice.get(`/v1/companies/${w.p.company}/admission-limits`, w.h).expect(200);
    expect(lim.body.rolling24hMicros).toBe(1_000_000);
    const a = await w.approve(w.alice, { spendLimitMicros: 1_000_000 });
    const b = await w.approve(w.alice, { spendLimitMicros: 1_000_000 });
    await w.shift(a.id, 5);
    await w.shift(b.id, 4);
    expect(await w.fire()).toMatchObject({ claimed: 2, fired: 2 });
    const first = (await occ(a.id)).run_id!;
    const second = (await occ(b.id)).run_id!;
    expect(await admission(first)).toMatchObject({ state: 'admitted', attended: false });
    expect(await spend(first)).toMatchObject([{ reserved_micros: '1000000' }]);
    expect(await admission(second)).toMatchObject({ state: 'held', reason: 'budget_exhausted' });
    expect((await w.read(w.alice, b.id)).disposition).toBe('held');
    // Replaying the scheduler reserves nothing more.
    await w.fire();
    expect(await spend(first)).toMatchObject([{ reserved_micros: '1000000' }]);
    expect(await spend(second)).toEqual([]);
  });
});

describe('Cowork 19a: the registered scheduler', () => {
  it('an API with ROUTINES_SCHEDULER=true fires a due approved occurrence on its timer', async () => {
    const r = await w.approve(w.alice);
    await w.shift(r.id, 4);
    // A second API process with every other background job off (ADR-0231 consequences).
    const scheduler = await startNative(w.db.runtimeUrl, {
      NODE_ENV: 'test',
      TEMPORAL_TASK_QUEUE: w.taskQueue,
      ROUTINES_SCHEDULER: 'true',
      ROUTINES_POLL_MS: '200',
    });
    try {
      const deadline = Date.now() + 30_000;
      while ((await occ(r.id)).state !== 'fired' && Date.now() < deadline)
        await new Promise((done) => setTimeout(done, 200));
    } finally {
      await stopNative(scheduler.child);
    }
    const o = await occ(r.id);
    expect(o).toMatchObject({ state: 'fired', claim_count: 1 });
    const tasks = await tasksOf(o.id);
    expect(tasks).toHaveLength(1);
    expect((await runsOf(tasks[0]!.id)).map((x) => x.id)).toEqual([o.run_id]);
    const record = await w.read(w.alice, r.id);
    expect(record).toMatchObject({ authority: 'consumed', runId: o.run_id });
    expect(record.history.map((e) => e.kind)).toEqual(['approved', 'fired']);
  });
});
