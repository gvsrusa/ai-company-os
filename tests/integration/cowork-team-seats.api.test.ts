import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Team, TeamAssignment } from '@aicos/contracts';
import { teamSeatWorld, type TeamSeatWorld } from '../support/team-seats.js';

/**
 * Cowork 17c (docs/design/cowork/BATCH6.md §17c, ADR-0230 addendum): a team over one applied
 * plan with stable seats — one employee in several seats — reasoning generations, and per-seat
 * wake, retry, pause, resume and reset. Everything goes through the native API with real
 * Keycloak tokens and RLS; the world is in tests/support/team-seats.ts. The tests run in order
 * and share one world.
 */
let w: TeamSeatWorld;
let team: Team;
let apiRun1: string;
let feedRun1: string;
const ta = (r: { body: unknown }) => TeamAssignment.parse(r.body);

beforeAll(async () => {
  w = await teamSeatWorld('team-seats');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 17c team seats', () => {
  it('sets up one team with ada in three seats; replays; refuses a reused key and a second team', async () => {
    const closed = await w
      .createTeam(
        w.alice,
        w.seatsBody({
          seats: [
            { assignmentKey: 'schema', agentId: w.ids.ada, role: 'leader' },
            { assignmentKey: 'closed', agentId: w.ids.ada, role: 'member' },
          ],
        }),
      )
      .expect(409);
    expect(closed.body.code).toBe('team_seat_invalid');
    const body = w.seatsBody({ clientRequestId: 'team-setup-0001' });
    team = Team.parse((await w.createTeam(w.alice, body).expect(201)).body);
    expect(team).toMatchObject({
      draftId: w.draftId,
      workspace: 'task_records',
      status: 'active',
      rosterRevision: 1,
      viewer: { canEditRoster: true },
    });
    expect(team.seats.map((s) => [s.assignment.key, s.role, s.employee.id])).toEqual([
      ['schema', 'leader', w.ids.ada],
      ['api', 'member', w.ids.ada],
      ['feed', 'member', w.ids.ada],
    ]);
    // Three distinct seats for one employee: the seat id is the selection key.
    expect(new Set(team.seats.map((s) => s.id)).size).toBe(3);
    expect(team.seats.every((s) => s.reasoningGeneration === 1)).toBe(true);
    const replay = Team.parse((await w.createTeam(w.alice, body).expect(200)).body);
    expect(replay.id).toBe(team.id);
    const reused = await w.createTeam(w.alice, { ...body, name: 'Other' }).expect(409);
    expect(reused.body.code).toBe('team_key_reused');
    const second = await w.createTeam(w.alice, w.seatsBody()).expect(409);
    expect(second.body.code).toBe('team_plan_taken');
    const list = await w.list(w.carol);
    expect(list.teams.map((t) => t.id)).toEqual([team.id]);
    expect(list.viewer.canCreate).toBe(false);
  });

  it('an auditor reads the seats but controls nothing and sees no mailbox', async () => {
    const t = await w.team(w.carol, team.id);
    expect(t.viewer).toEqual({ canEditRoster: false, canClose: false });
    for (const s of t.seats) {
      expect(s.allowedControls).toEqual([]);
      expect(s.mailbox).toBeNull();
    }
  });

  it('a steward wakes an idle seat through the start path; a replay starts nothing more', async () => {
    const api = await w.seat(w.dave, team.id, 'api');
    expect(api).toMatchObject({ execution: 'idle', viewer: { steward: true } });
    expect(api.allowedControls).toEqual(['wake', 'pause', 'reset']);
    const before = await w.runCount();
    const first = await w.control(w.dave, api, 'wake', { clientRequestId: 'wake-api-0001' });
    expect(first.status).toBe(201);
    const r = w.receipt(first);
    expect(r).toMatchObject({ kind: 'wake', generationBefore: 1, generationAfter: 1 });
    expect(r.startedRunId).not.toBeNull();
    expect(r.seat).toMatchObject({ execution: 'working', run: { id: r.startedRunId } });
    apiRun1 = r.startedRunId!;
    const again = await w
      .control(w.dave, api, 'wake', { clientRequestId: 'wake-api-0001' })
      .expect(200);
    expect(w.receipt(again).id).toBe(r.id);
    expect(await w.runCount()).toBe(before + 1);
  });

  it('a double wake starts exactly one run', async () => {
    const feed = await w.seat(w.bob, team.id, 'feed');
    const before = await w.runCount();
    const results = await Promise.all([
      w.control(w.bob, feed, 'wake'),
      w.control(w.bob, feed, 'wake'),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(201);
    expect([409, 412]).toContain(statuses[1]);
    expect(await w.runCount()).toBe(before + 1);
    feedRun1 = w.receipt(results.find((r) => r.status === 201)!).startedRunId!;
    const now = await w.seat(w.bob, team.id, 'feed');
    const late = await w.control(w.bob, now, 'wake').expect(409);
    expect(late.body.code).toBe('team_seat_control_unavailable');
  });

  it('a lost heartbeat reads as dormant, not as a failure, and is not woken over', async () => {
    await w.loseHeartbeat(feedRun1);
    const feed = await w.seat(w.bob, team.id, 'feed');
    expect(feed).toMatchObject({ execution: 'dormant', run: { id: feedRun1, state: 'queued' } });
    expect(feed.heartbeatAt).not.toBeNull();
    expect(feed.allowedControls).toEqual(['pause', 'reset']);
    const wake = await w.control(w.bob, feed, 'wake').expect(409);
    expect(wake.body.code).toBe('team_seat_control_unavailable');
    expect(wake.body.detail).toContain('no heartbeat');
    const retry = await w.control(w.bob, feed, 'retry').expect(409);
    expect(retry.body.detail).toContain('observed failure');
  });

  it('resetting one seat fences its run while the sibling seat of the same employee keeps working', async () => {
    expect(await w.fence(apiRun1)).toBeNull();
    const api = await w.seat(w.dave, team.id, 'api');
    expect(api.history).toMatchObject({ runs: 1, receipts: 1 });
    const stale = await w.control(w.dave, api, 'reset', { version: api.version - 1 }).expect(412);
    expect(stale.body.status).toBe(412);
    const r = w.receipt(
      await w.control(w.dave, api, 'reset', { note: 'Context drifted' }).expect(201),
    );
    expect(r).toMatchObject({
      kind: 'reset',
      generationBefore: 1,
      generationAfter: 2,
      supersededRunId: apiRun1,
      seat: { reasoningGeneration: 2, execution: 'idle', run: null },
    });
    // Retained history: the earlier run and receipts still count for the seat.
    expect(r.seat.history).toMatchObject({ runs: 1, receipts: 2 });
    // A late tool call or callback of the superseded generation has no effect.
    expect(await w.fence(apiRun1)).toContain('team_seat_superseded');
    // The sibling seat (also ada) keeps its generation and its run may still act.
    const feed = await w.seat(w.bob, team.id, 'feed');
    expect(feed.reasoningGeneration).toBe(1);
    expect(await w.fence(feedRun1)).toBeNull();
    // The leader's run (ada again) is unaffected too.
    expect(await w.fence(w.leaderRun)).toBeNull();
  });

  it('a wake re-checks admission: a task still held by the old run is not started', async () => {
    const api = await w.seat(w.dave, team.id, 'api');
    expect(api.allowedControls).toContain('wake');
    const before = await w.runCount();
    const refused = await w.control(w.dave, api, 'wake');
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await w.runCount()).toBe(before);
    expect((await w.seat(w.dave, team.id, 'api')).history.receipts).toBe(api.history.receipts);
  });

  it('after the old run ends, a wake starts generation 2; an observed failure offers retry', async () => {
    await w.finish(apiRun1, 'failed');
    let api = await w.seat(w.dave, team.id, 'api');
    // The failed run belongs to generation 1, so generation 2 is still idle.
    expect(api.execution).toBe('idle');
    const woke = w.receipt(await w.control(w.dave, api, 'wake').expect(201));
    expect(woke.generationAfter).toBe(2);
    const apiRun2 = woke.startedRunId!;
    expect(await w.fence(apiRun2)).toBeNull();
    await w.finish(apiRun2, 'failed');
    api = await w.seat(w.dave, team.id, 'api');
    expect(api).toMatchObject({ execution: 'failed', run: { id: apiRun2, state: 'failed' } });
    expect(api.allowedControls).toEqual(['retry', 'pause', 'reset']);
    const retried = w.receipt(await w.control(w.dave, api, 'retry').expect(201));
    expect(retried.startedRunId).not.toBe(apiRun2);
    expect(retried.seat.execution).toBe('working');
  });

  it('a pause racing a child admission never admits work to a paused seat', async () => {
    const propose = async () => {
      const p = ta(await w.propose(w.alice, w.terms('feed', { capMicros: 100_000 })).expect(201));
      return ta(await w.decide(w.alice, p, 'review', { decision: 'approve' }).expect(200));
    };
    const first = await propose();
    const feed = await w.seat(w.bob, team.id, 'feed');
    const [admitted, paused] = await Promise.all([
      w.decide(w.alice, first, 'admission'),
      w.control(w.bob, feed, 'pause'),
    ]);
    expect(paused.status).toBe(201);
    if (admitted.status === 200) {
      // Admission won the race: the pause preserved its reservation.
      expect(ta(admitted).admission?.reservedMicros).toBe(100_000);
    } else {
      expect(admitted.status).toBe(409);
      expect(admitted.body.code).toBe('team_seat_paused');
    }
    // With the seat paused, no further admission to it.
    const second = await propose();
    const held = await w.decide(w.alice, second, 'admission').expect(409);
    expect(held.body.code).toBe('team_seat_paused');
    // Paused seats offer only resume and reset; wake is refused.
    const p = await w.seat(w.bob, team.id, 'feed');
    expect(p).toMatchObject({ state: 'paused', pause: { by: w.ids.bob } });
    expect(p.allowedControls).toEqual(['resume', 'reset']);
    await w.control(w.bob, p, 'resume').expect(201);
    const fresh = await w.one(w.alice, second.id);
    expect(ta(await w.decide(w.alice, fresh, 'admission').expect(200)).status).toBe('admitted');
  });

  it('mail counts follow the current steward of the assignment', async () => {
    await w
      .send(w.alice, {
        senderKey: 'schema',
        recipientKey: 'api',
        clientMessageId: 'seat-mail-0001',
        body: 'Schema is ready.',
      })
      .expect(201);
    const forDave = await w.seat(w.dave, team.id, 'api');
    expect(forDave.mailbox).toEqual({ unacknowledged: 1 });
    expect((await w.seat(w.bob, team.id, 'api')).mailbox).toBeNull();
    // The sibling seat held by the same employee has its own mailbox.
    expect((await w.seat(w.bob, team.id, 'feed')).mailbox).toEqual({ unacknowledged: 0 });
    // Move the api assignment's review to bob: mail access moves with it.
    const task = await w.q<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [
      w.tasks.api,
    ]);
    await w.alice
      .patch(
        `/v1/tasks/${w.tasks.api}`,
        { reviewerUserId: w.ids.bob },
        { ...w.h, 'If-Match': `"${task[0]!.version}"` },
      )
      .expect(200);
    expect((await w.seat(w.bob, team.id, 'api')).mailbox).toEqual({ unacknowledged: 1 });
    expect((await w.seat(w.dave, team.id, 'api')).mailbox).toBeNull();
  });

  it('approval badges count only requests the reader may decide', async () => {
    const api = await w.seat(w.alice, team.id, 'api');
    const run = api.run!.id;
    await w.q(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type,
         requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at)
       VALUES ($1,$2,'pull_request.merge','{"pr":7}','sha256:' || repeat('7', 64),'agent',$3,$4,'merge',0,1,
               'member',now() + interval '1 hour')`,
      [w.tenant, w.p.company, w.ids.ada, run],
    );
    // The merge policy names admins as approvers: only alice (owner) may decide it; members bob
    // and dave (who also started the run) and auditor carol may not.
    expect((await w.seat(w.alice, team.id, 'api')).approvals.eligible).toBe(1);
    expect((await w.seat(w.bob, team.id, 'api')).approvals.eligible).toBe(0);
    expect((await w.seat(w.dave, team.id, 'api')).approvals.eligible).toBe(0);
    expect((await w.seat(w.carol, team.id, 'api')).approvals.eligible).toBe(0);
    expect((await w.seat(w.alice, team.id, 'feed')).approvals.eligible).toBe(0);
  });

  it('a result from a superseded generation is not staged', async () => {
    // A delegation from the leader to api, admitted and bound to a run of generation 2.
    let d = ta(await w.propose(w.alice, w.terms('api', { capMicros: 50_000 })).expect(201));
    d = ta(await w.decide(w.alice, d, 'review', { decision: 'approve' }).expect(200));
    d = ta(await w.decide(w.alice, d, 'admission').expect(200));
    let api = await w.seat(w.bob, team.id, 'api');
    await w.finish(api.run!.id, 'failed');
    api = await w.seat(w.bob, team.id, 'api');
    const run = w.receipt(await w.control(w.bob, api, 'retry').expect(201)).startedRunId!;
    d = ta(await w.decide(w.bob, d, 'child-run', { runId: run }).expect(200));
    const file = await w.write(run, 'export const orders = [];\n');
    // Reset the seat: the bound run's generation is superseded, so its bytes are not staged.
    api = await w.seat(w.bob, team.id, 'api');
    const reset = w.receipt(await w.control(w.bob, api, 'reset').expect(201));
    expect(reset).toMatchObject({ generationAfter: 3, supersededRunId: run });
    const refused = await w.bob
      .post(
        `/v1/team-assignments/${d.id}/results`,
        { path: 'src/api/orders.ts', baseDigest: null, artifactId: file.artifact },
        w.h,
      )
      .expect(409);
    expect(refused.body.code).toBe('team_seat_result_superseded');
    expect(await w.fence(run)).toContain('team_seat_superseded');
  });

  it('roster edits compare-and-set the revision; promotion keeps one leader; removal fences', async () => {
    let t = await w.team(w.alice, team.id);
    const feed = t.seats.find((s) => s.assignment.key === 'feed')!;
    const stale = await w.alice
      .patch(
        `/v1/teams/${t.id}/seats/${feed.id}`,
        { role: 'leader' },
        { ...w.h, 'If-Match': `"${t.rosterRevision - 1 || 99}"` },
      )
      .expect(412);
    expect(stale.body.status).toBe(412);
    t = Team.parse(
      (
        await w.alice
          .patch(
            `/v1/teams/${t.id}/seats/${feed.id}`,
            { role: 'leader' },
            { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
          )
          .expect(200)
      ).body,
    );
    expect(t.seats.filter((s) => s.role === 'leader').map((s) => s.assignment.key)).toEqual([
      'feed',
    ]);
    const leader = t.seats.find((s) => s.role === 'leader')!;
    const removeLeader = await w.alice
      .patch(
        `/v1/teams/${t.id}/seats/${leader.id}`,
        { removed: true },
        { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
      )
      .expect(409);
    expect(removeLeader.body.code).toBe('team_seat_invalid');
    // Remove the schema seat (a member now): its runs are fenced, its reservations untouched.
    const schema = t.seats.find((s) => s.assignment.key === 'schema')!;
    const reservations = async () =>
      (
        await w.q<{ n: string }>(
          `SELECT count(*) AS n FROM model_spend_reservations WHERE agent_run_id = $1`,
          [w.leaderRun],
        )
      )[0]!.n;
    const held = await reservations();
    t = Team.parse(
      (
        await w.alice
          .patch(
            `/v1/teams/${t.id}/seats/${schema.id}`,
            { removed: true },
            { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
          )
          .expect(200)
      ).body,
    );
    expect(t.seats.find((s) => s.id === schema.id)).toMatchObject({
      state: 'removed',
      allowedControls: [],
    });
    expect(await w.fence(w.leaderRun)).toContain('team_seat_removed');
    expect(await reservations()).toBe(held);
    // Re-seating the assignment adds a new seat; a new employee would start a new generation.
    t = Team.parse(
      (
        await w.alice
          .post(
            `/v1/teams/${t.id}/seats`,
            { assignmentKey: 'schema', agentId: w.ids.rex },
            { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
          )
          .expect(201)
      ).body,
    );
    const reseated = t.seats.find((s) => s.assignment.key === 'schema' && s.state !== 'removed')!;
    expect(reseated).toMatchObject({ employee: { id: w.ids.rex }, reasoningGeneration: 1 });
    const swapped = Team.parse(
      (
        await w.alice
          .patch(
            `/v1/teams/${t.id}/seats/${reseated.id}`,
            { agentId: w.ids.ada },
            { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
          )
          .expect(200)
      ).body,
    );
    expect(swapped.seats.find((s) => s.id === reseated.id)).toMatchObject({
      employee: { id: w.ids.ada },
      reasoningGeneration: 2,
    });
  });

  it('closing the team stops roster edits and controls', async () => {
    let t = await w.team(w.alice, team.id);
    t = Team.parse(
      (
        await w.alice
          .patch(
            `/v1/teams/${t.id}`,
            { status: 'closed' },
            { ...w.h, 'If-Match': `"${t.rosterRevision}"` },
          )
          .expect(200)
      ).body,
    );
    expect(t).toMatchObject({ status: 'closed', viewer: { canEditRoster: false } });
    expect(t.seats.every((s) => s.allowedControls.length === 0)).toBe(true);
    const api = t.seats.find((s) => s.assignment.key === 'api')!;
    const r = await w.control(w.bob, api, 'pause').expect(409);
    expect(r.body.code).toBe('team_seat_control_unavailable');
    // A new team may be set up for the plan once the old one is closed.
    expect((await w.list(w.alice)).viewer.canCreate).toBe(true);
  });
});
