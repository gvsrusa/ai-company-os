import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  OneShotRoutineList,
  RecurringRoutine,
  RecurringRoutineList,
  type RecurringRoutineTerms,
} from '@aicos/contracts';
import { TEST_ENVELOPE_KEY } from '../support/env.js';
import { intervalSoon, recurrenceWorld, type RecurrenceWorld } from '../support/recurrence.js';

/**
 * Cowork 19b (ADR-0231 addendum): one approved recurring schedule creates at most one task per
 * eligible instant; a week offline under skip starts none of the missed tasks; an explicit
 * catch-up starts at most one; continuing context records the authorized conversation revision;
 * a paused, expired or unsponsored schedule initiates no new work. Real PostgreSQL (RLS as
 * app_runtime), Keycloak tokens and Temporal (no worker listens). The scheduler is the real
 * `aicos-api fire-routines` job.
 */
let w: RecurrenceWorld;
const DAY = 86_400;

const occurrences = (routine: string) =>
  w.q<{
    id: string;
    state: string;
    routine_revision: number;
    task_id: string | null;
    run_id: string | null;
    late: boolean;
    reason_code: string | null;
    claim_count: number;
    context_session_revision: number | null;
  }>(
    `SELECT id, state, routine_revision, task_id, run_id, late, reason_code, claim_count,
            context_session_revision
       FROM routine_occurrences WHERE routine_id = $1 ORDER BY due_at, created_at`,
    [routine],
  );
const tasksOf = async (routine: string) =>
  w.q<{ id: string }>(
    `SELECT t.id FROM tasks t JOIN routine_occurrences o ON t.source_ref = 'routine-occurrence:' || o.id
      WHERE o.routine_id = $1`,
    [routine],
  );
const ifm = (r: { version: number }) => ({ ...w.h, 'If-Match': `"${r.version}"` });
const act = (r: RecurringRoutine, action: string, body: object = {}, who = w.alice) =>
  who.post(`/v1/recurring-routines/${r.id}/${action}`, body, ifm(r));
const session = async (owner: string, revision: number) => {
  const id = randomUUID();
  await w.q(
    `INSERT INTO cowork_sessions (id, tenant_id, company_id, project_id, owner_id, client_session_id,
                                  title, revision)
     VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), 'Digest thread', $6)`,
    [id, w.tenant, w.p.company, w.p.commerceProject, owner, revision],
  );
  return id;
};

beforeAll(async () => {
  w = await recurrenceWorld('routine-recurrence');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 19b: preview and approval', () => {
  it('previews cron instants in local time and UTC, with spring and fall DST made explicit', async () => {
    const shown = await w.rpreview(w.alice, {
      schedule: { kind: 'cron', expression: '30 2 * * *' },
      timeZone: 'Europe/Berlin',
      fold: 'later',
      endsAt: '2027-11-02T00:00:00Z',
    });
    expect(shown.schedule.upcoming).toHaveLength(5);
    for (const i of shown.schedule.upcoming) expect(i.localTime.endsWith('T02:30')).toBe(true);
    // 2027-03-28 02:30 does not exist in Berlin; 2027-10-31 02:30 occurs twice (later used).
    expect(shown.schedule.dst.skippedLocalTimes).toContain('2027-03-28T02:30');
    expect(shown.schedule.dst.repeatedLocalTimes).toEqual([
      {
        at: '2027-10-31T01:30:00.000Z',
        localTime: '2027-10-31T02:30',
        utcOffsetSeconds: 3600,
        fold: 'later',
      },
    ]);
    expect(shown.terms).toMatchObject({
      occurrenceCapMicros: 0,
      cumulativeCapMicros: 0,
      missedTrigger: 'skip',
      context: { kind: 'fresh' },
      fold: 'later',
    });
    expect(shown.canApprove).toBe(true);
    expect(await w.q(`SELECT 1 FROM routines WHERE kind = 'recurring'`)).toEqual([]);
  });

  it('keeps interval spacing in elapsed time across a DST change', async () => {
    const shown = await w.rpreview(w.alice, {
      schedule: { kind: 'interval', everySeconds: DAY, anchorLocalTime: '2027-03-27T12:00' },
      timeZone: 'Europe/Berlin',
      endsAt: '2027-04-10T00:00:00Z',
    });
    expect(shown.schedule.upcoming.slice(0, 2)).toEqual([
      {
        at: '2027-03-27T11:00:00.000Z',
        localTime: '2027-03-27T12:00',
        utcOffsetSeconds: 3600,
        fold: null,
      },
      {
        at: '2027-03-28T11:00:00.000Z',
        localTime: '2027-03-28T13:00',
        utcOffsetSeconds: 7200,
        fold: null,
      },
    ]);
  });

  it('refuses schedules closer than 15 minutes, past the end, or with an unknown zone', async () => {
    const base = `/v1/companies/${w.p.company}/recurring-routines/preview`;
    for (const over of [
      { schedule: { kind: 'cron' as const, expression: '0,5 * * * *' } },
      { endsAt: new Date(Date.now() + 400 * DAY * 1000).toISOString() },
      { timeZone: 'Mars/Olympus' },
      { schedule: { kind: 'cron' as const, expression: '0 0 30 2 *' } },
    ])
      expect((await w.alice.post(base, w.rterms(over), w.h)).status).toBe(400);
  });

  it('approves a schedule and materializes exactly one waiting occurrence', async () => {
    const r = await w.rapprove(w.alice);
    expect(r).toMatchObject({ authority: 'enabled', revision: 1, kind: 'recurring' });
    expect(r.sponsor?.userId).toBe(w.ids.alice);
    expect(r.next?.dueAt).toBe(r.upcoming[0]?.at);
    expect(await occurrences(r.id)).toHaveLength(1);
    const list = RecurringRoutineList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/recurring-routines`, w.h).expect(200)).body,
    );
    expect(list.items.map((i) => i.id)).toContain(r.id);
    // The one-shot list and record never show a recurring schedule.
    const oneShots = OneShotRoutineList.parse(
      (await w.alice.get(`/v1/companies/${w.p.company}/routines`, w.h).expect(200)).body,
    );
    expect(oneShots.items.map((i) => i.id)).not.toContain(r.id);
    await w.alice.get(`/v1/routines/${r.id}`, w.h).expect(404);
    await act(r, 'cancel').expect(200);
  });

  it('refuses a stale preview', async () => {
    const t = w.rterms();
    const shown = await w.rpreview(w.alice, t);
    await w.q(`UPDATE agents SET version = version + 1 WHERE id = $1`, [w.agent]);
    const res = await w.alice
      .post(
        `/v1/companies/${w.p.company}/recurring-routines`,
        { ...t, previewBasis: shown.basis },
        w.h,
      )
      .expect(412);
    expect(res.body.code).toBe('routine_preview_stale');
  });
});

describe('Cowork 19b: firing and reconciliation', () => {
  it('fires each eligible instant once and materializes the next', async () => {
    const r = await w.rapprove(w.dave);
    await w.rshift(r.id, 3);
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    const [first, next] = await occurrences(r.id);
    expect(first).toMatchObject({ state: 'fired', late: false });
    expect(next).toMatchObject({ state: 'scheduled' });
    expect(await tasksOf(r.id)).toHaveLength(1);
    // Restart after child creation: nothing is due, nothing duplicates.
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(r.id)).toHaveLength(1);
    const record = await w.rread(w.alice, r.id);
    expect(record.occurrences[1]).toMatchObject({ taskId: first!.task_id, runId: first!.run_id });
    expect(record.lastOccurrence?.state).toBe('fired');
    await act(record, 'cancel').expect(200);
  });

  it('a week offline under skip starts none of the missed tasks', async () => {
    const r = await w.rapprove(w.alice, { schedule: intervalSoon(DAY) });
    await w.rshift(r.id, 7 * 24 * 60 + 60);
    expect(await w.fire()).toMatchObject({ claimed: 1, skipped: 1, fired: 0 });
    expect(await tasksOf(r.id)).toHaveLength(0);
    const record = await w.rread(w.alice, r.id);
    const skipped = record.history.find((e) => e.kind === 'skipped_interval');
    expect(skipped).toMatchObject({ reasonCode: 'missed', skippedCount: 7, catchUpDueAt: null });
    expect(record.occurrences.at(-1)).toMatchObject({ state: 'skipped', reasonCode: 'missed' });
    // The next instant is in the future: nothing more fires.
    expect(Date.parse(record.next!.dueAt)).toBeGreaterThan(Date.now());
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    await act(record, 'cancel').expect(200);
  });

  it('an approved catch-up starts exactly one task for the recovery window', async () => {
    const r = await w.rapprove(w.alice, {
      schedule: intervalSoon(DAY),
      missedTrigger: 'catch_up_once',
    });
    await w.rshift(r.id, 7 * 24 * 60 + 60);
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(r.id)).toHaveLength(1);
    const record = await w.rread(w.alice, r.id);
    expect(record.occurrences.at(-1)).toMatchObject({ state: 'fired', late: true });
    expect(record.history.find((e) => e.kind === 'skipped_interval')).toMatchObject({
      skippedCount: 7,
      catchUpDueAt: record.occurrences.at(-1)!.dueAt,
    });
    await act(record, 'cancel').expect(200);
  });

  it('two schedulers decide one occurrence once', async () => {
    const r = await w.rapprove(w.alice);
    await w.rshift(r.id, 3);
    const passes = await Promise.all([w.fire(), w.fire()]);
    expect(passes.reduce((n, p) => n + (p.fired ?? 0), 0)).toBe(1);
    expect(await tasksOf(r.id)).toHaveLength(1);
    await act(await w.rread(w.alice, r.id), 'cancel').expect(200);
  });

  it('recovers an occurrence after a scheduler lost its lease before creating the child', async () => {
    const r = await w.rapprove(w.alice);
    await w.rshift(r.id, 3);
    await w.q(`SELECT * FROM auth.claim_routine_occurrences(10, 600)`);
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(r.id)).toHaveLength(0);
    await w.q(
      `UPDATE routine_occurrences SET claimed_until = now() - interval '1 second'
        WHERE routine_id = $1 AND state = 'scheduled'`,
      [r.id],
    );
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    expect((await occurrences(r.id))[0]).toMatchObject({ state: 'fired', claim_count: 2 });
    expect(await tasksOf(r.id)).toHaveLength(1);
    await act(await w.rread(w.alice, r.id), 'cancel').expect(200);
  });

  it('a pause racing a claim wins or loses whole', async () => {
    const r = await w.rapprove(w.alice);
    await w.rshift(r.id, 3);
    const [paused, pass] = await Promise.all([act(r, 'pause').then((x) => x.status), w.fire()]);
    expect(paused).toBe(200);
    const record = await w.rread(w.alice, r.id);
    expect(record.authority).toBe('paused');
    const tasks = await tasksOf(r.id);
    expect(tasks.length).toBe(pass.fired ?? 0);
    expect(tasks.length).toBeLessThanOrEqual(1);
    // Paused: a due occurrence is skipped, never started.
    await w.rshift(r.id, 20);
    await w.fire();
    expect(await tasksOf(r.id)).toHaveLength(tasks.length);
    await act(await w.rread(w.alice, r.id), 'cancel').expect(200);
  });

  it('shows what happens to missed instants before resuming, then skips them', async () => {
    let r = await w.rapprove(w.alice);
    r = RecurringRoutine.parse((await act(r, 'pause').expect(200)).body);
    await w.rshift(r.id, 50);
    const shown = await w.resumePreview(w.alice, r.id);
    expect(shown.expired).toBe(false);
    expect(shown.skipped.count).toBeGreaterThanOrEqual(3);
    expect(shown.catchUp).toMatchObject({ approved: false, available: false });
    const refused = await act(r, 'resume', { previewBasis: shown.basis, catchUp: true }).expect(
      409,
    );
    expect(refused.body.code).toBe('routine_authority_conflict');
    r = RecurringRoutine.parse(
      (await act(r, 'resume', { previewBasis: shown.basis }).expect(200)).body,
    );
    expect(r.authority).toBe('enabled');
    expect(r.history.find((e) => e.kind === 'skipped_interval')).toMatchObject({
      reasonCode: 'paused',
      skippedCount: shown.skipped.count,
    });
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(r.id)).toHaveLength(0);
    await act(r, 'cancel').expect(200);
  });

  it('resumes with the one approved catch-up when chosen', async () => {
    let r = await w.rapprove(w.alice, { missedTrigger: 'catch_up_once' });
    r = RecurringRoutine.parse((await act(r, 'pause').expect(200)).body);
    await w.rshift(r.id, 50);
    const shown = await w.resumePreview(w.alice, r.id);
    expect(shown.catchUp).toMatchObject({
      approved: true,
      available: true,
      dueAt: shown.skipped.last,
    });
    r = RecurringRoutine.parse(
      (await act(r, 'resume', { previewBasis: shown.basis, catchUp: true }).expect(200)).body,
    );
    expect(await w.fire()).toMatchObject({ fired: 1 });
    expect(await w.fire()).toMatchObject({ claimed: 0 });
    expect(await tasksOf(r.id)).toHaveLength(1);
    await act(await w.rread(w.alice, r.id), 'cancel').expect(200);
  });

  it('refuses to resume after the authority ended', async () => {
    let r = await w.rapprove(w.alice);
    r = RecurringRoutine.parse((await act(r, 'pause').expect(200)).body);
    await w.arrange(
      `UPDATE routine_revisions SET ends_at = now() - interval '1 minute', created_at = now() - interval '1 hour',
              anchor_at = now() - interval '2 hours' WHERE routine_id = $1`,
      [r.id],
    );
    const shown = await w.resumePreview(w.alice, r.id);
    expect(shown.expired).toBe(true);
    const res = await act(r, 'resume', { previewBasis: shown.basis }).expect(409);
    expect(res.body.code).toBe('routine_authority_conflict');
    expect((await w.rread(w.alice, r.id)).viewer.canResume).toBe(false);
  });

  it('a revision supersedes the waiting occurrence and stale versions are refused', async () => {
    const r = await w.rapprove(w.alice);
    const changed = w.rterms({
      instruction: 'Check commerce and billing.',
      schedule: intervalSoon(1800),
    });
    const shown = await w.rpreview(w.alice, changed);
    const stale = await w.alice
      .post(
        `/v1/recurring-routines/${r.id}/revisions`,
        { ...changed, previewBasis: shown.basis },
        { ...w.h, 'If-Match': `"${r.version + 5}"` },
      )
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    const revised = RecurringRoutine.parse(
      (await act(r, 'revisions', { ...changed, previewBasis: shown.basis }).expect(200)).body,
    );
    expect(revised).toMatchObject({ revision: 2, terms: { instruction: changed.instruction } });
    const o = await occurrences(r.id);
    expect(o.map((x) => [x.routine_revision, x.state, x.reason_code])).toEqual([
      [1, 'cancelled', 'superseded'],
      [2, 'scheduled', null],
    ]);
    await act(revised, 'cancel').expect(200);
  });

  it('continuing context records the authorized revision; revoked access denies the occurrence', async () => {
    const own = await session(w.ids.alice!, 3);
    const a = await w.rapprove(w.alice, {
      context: { kind: 'continuing', sessionId: own, boundary: 'latest' },
    });
    await w.rshift(a.id, 3);
    expect(await w.fire()).toMatchObject({ fired: 1 });
    expect((await occurrences(a.id))[0]!.context_session_revision).toBe(3);
    const ra = await w.rread(w.alice, a.id);
    expect(ra.occurrences.at(-1)!.context).toEqual({ sessionId: own, revision: 3 });
    await act(ra, 'cancel').expect(200);

    const shared = await session(w.ids.alice!, 5);
    await w.q(
      `INSERT INTO cowork_session_participants (tenant_id, session_id, user_id, added_by)
       VALUES ($1, $2, $3, $4)`,
      [w.tenant, shared, w.ids.dave, w.ids.alice],
    );
    const d = await w.rapprove(w.dave, {
      context: { kind: 'continuing', sessionId: shared, boundary: 'pinned', pinnedRevision: 2 },
    });
    await w.q(`DELETE FROM cowork_session_participants WHERE session_id = $1`, [shared]);
    await w.rshift(d.id, 3);
    expect(await w.fire()).toMatchObject({ denied: 1 });
    expect((await occurrences(d.id))[0]).toMatchObject({
      state: 'denied',
      reason_code: 'context_access_revoked',
    });
    expect(await tasksOf(d.id)).toHaveLength(0);
    await act(await w.rread(w.dave, d.id), 'cancel', {}, w.dave).expect(200);
  });

  it('exhausting the cumulative cap across occurrences ends the schedule', async () => {
    await w.alice
      .put(
        `/v1/companies/${w.p.company}/admission-limits`,
        {
          perOccurrenceMicros: 1_000_000,
          rolling24hMicros: 10_000_000,
          expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
        { ...w.h, 'If-Match': '"0"' },
      )
      .expect(200);
    const r = await w.rapprove(w.alice, {
      occurrenceCapMicros: 1_000_000,
      cumulativeCapMicros: 1_000_000,
    });
    await w.rshift(r.id, 3);
    expect(await w.fire()).toMatchObject({ fired: 1 });
    const first = (await occurrences(r.id))[0]!;
    const reserved = await w.q<{ reserved_micros: string }>(
      `SELECT s.reserved_micros FROM admission_reservations s JOIN admission_requests q ON q.id = s.request_id
        WHERE q.run_id = $1 AND s.resource_kind = 'spend'`,
      [first.run_id],
    );
    expect(reserved).toEqual([{ reserved_micros: '1000000' }]);
    await w.rshift(r.id, 15);
    expect(await w.fire()).toMatchObject({ denied: 1 });
    const record = await w.rread(w.alice, r.id);
    expect(record.authority).toBe('ended');
    expect(record.occurrences[0]).toMatchObject({ reasonCode: 'cumulative_cap_exhausted' });
    expect(record.spentMicros).toBe(1_000_000);
    expect(await tasksOf(r.id)).toHaveLength(1);
  });

  it('an unsponsored schedule initiates no new work', async () => {
    const r = await w.rapprove(w.dave);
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
    try {
      await w.rshift(r.id, 3);
      expect(await w.fire()).toMatchObject({ denied: 1 });
      expect(await tasksOf(r.id)).toHaveLength(0);
    } finally {
      await w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
          { reason: 'Back' },
          { 'If-Match': `"${await version()}"` },
        )
        .expect(200);
    }
    await act(await w.rread(w.alice, r.id), 'cancel').expect(200);
  });

  it('migrated one-shot routines still fire through the shared scheduler', async () => {
    const one = await w.approve(w.alice);
    await w.shift(one.id, 4);
    expect(await w.fire()).toMatchObject({ claimed: 1, fired: 1 });
    expect((await w.read(w.alice, one.id)).authority).toBe('consumed');
    await w.alice.get(`/v1/recurring-routines/${one.id}`, w.h).expect(404);
  });
});

describe('Cowork 19b: agent-proposed drafts', () => {
  it('an agent proposes a draft; only a person activates it', async () => {
    const run = await w.queuedRun();
    const token = signEnvelope(
      { runId: run, tenantId: w.tenant, exp: Math.floor(Date.now() / 1000) + 600 },
      TEST_ENVELOPE_KEY,
    );
    const proposal: Partial<RecurringRoutineTerms> = w.rterms({ title: 'Proposed check' });
    delete proposal.projectId;
    delete proposal.agentId;
    const res = await w.api.anon
      .post(`/v1/agent-runs/${run}/routine-proposals`)
      .set('Authorization', `Bearer ${token}`)
      .send(proposal);
    expect(res.status).toBe(201);
    let draft = RecurringRoutine.parse(res.body);
    expect(draft).toMatchObject({ authority: 'draft', sponsor: null, next: null });
    expect(draft.origin).toEqual({ kind: 'agent', runId: run });
    expect(await occurrences(draft.id)).toEqual([]);
    // No envelope: refused.
    expect(
      (await w.api.anon.post(`/v1/agent-runs/${run}/routine-proposals`).send(proposal)).status,
    ).toBe(401);
    // The member previews the draft's terms and approves them in their own name.
    draft = await w.rread(w.dave, draft.id);
    const shown = await w.rpreview(w.dave, {
      title: 'Proposed check',
      schedule: proposal.schedule,
      endsAt: proposal.endsAt,
    });
    const enabled = RecurringRoutine.parse(
      (await act(draft, 'approval', { previewBasis: shown.basis }, w.dave).expect(200)).body,
    );
    expect(enabled).toMatchObject({ authority: 'enabled', sponsor: { userId: w.ids.dave } });
    expect(enabled.next).not.toBeNull();
    await act(enabled, 'cancel', {}, w.dave).expect(200);
  });
});
