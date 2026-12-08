import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TeamAssignment,
  TeamAssignmentAggregate,
  TeamAssignmentReconciliation,
  TeamAssignmentResolution,
  TeamMailMessage,
} from '@aicos/contracts';
import { teamAssignmentWorld, type TeamAssignmentWorld } from '../support/team-assignments.js';

/**
 * Cowork 17b (docs/design/cowork/BATCH5.md §17b, ADR-0230 addendum): bounded child delegation
 * under a leader's mandate, separate admission against the parent envelope, a bound child run,
 * fencing on removal or parent stop, staged results with conflicts, and an independent aggregate
 * review. Everything goes through the native API with real Keycloak tokens and RLS; the world is
 * in tests/support/team-assignments.ts. The tests run in order and share one world.
 */
let w: TeamAssignmentWorld;
const ta = (r: { body: unknown }) => TeamAssignment.parse(r.body);
const objectiveUrl = () => `/v1/objectives/${w.objective}/team-assignments`;
const counts = async () =>
  (
    await w.q<{ runs: string; admitted: string }>(
      `SELECT (SELECT count(*) FROM agent_runs) AS runs,
              (SELECT count(*) FROM team_assignments WHERE status = 'admitted') AS admitted`,
    )
  )[0]!;

let api: TeamAssignment;
let feed: TeamAssignment;
let apiRun: string;
let feedRun: string;

beforeAll(async () => {
  w = await teamAssignmentWorld('team-assign');
  // The leader's own model spend: 200 000 of the 900 000 envelope.
  await w.spend(w.leaderRun, 'settled', 200_000);
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 17b bounded child delegation', () => {
  it('a leader steward proposes; a replay returns the original; other terms are refused', async () => {
    const body = w.terms('api', { clientRequestId: 'req-api-00001', capMicros: 450_000 });
    const created = ta(await w.propose(w.alice, body).expect(201));
    expect(created).toMatchObject({
      status: 'proposed',
      outcome: 'awaiting_review',
      generation: 1,
      leader: { key: 'schema', taskId: w.tasks.schema },
      child: { key: 'api', employee: { id: w.ids.ada } },
      parent: { mandateId: w.mandate.id, sponsorId: w.ids.alice, active: true },
      proposedBy: { kind: 'person', userId: w.ids.alice, runId: null },
      capMicros: 450_000,
      admission: null,
      run: null,
    });
    const replay = ta(await w.propose(w.alice, body).expect(200));
    expect(replay.id).toBe(created.id);
    const reused = await w.propose(w.alice, { ...body, capMicros: 1000 }).expect(409);
    expect(reused.body.code).toBe('team_assignment_key_reused');
    api = created;
  });

  it('refuses a cap past the parent envelope, an expiry past the mandate and a closed child', async () => {
    const over = await w.propose(w.alice, w.terms('api', { capMicros: 900_001 })).expect(409);
    expect(over.body.code).toBe('team_assignment_scope_exceeded');
    const late = await w
      .propose(
        w.alice,
        w.terms('api', { expiresAt: new Date(Date.now() + 7_200_000).toISOString() }),
      )
      .expect(409);
    expect(late.body.code).toBe('team_assignment_scope_exceeded');
    const closed = await w.propose(w.alice, w.terms('closed')).expect(409);
    expect(closed.body.code).toBe('team_assignment_child_unavailable');
  });

  it('the leader run proposes for itself; a caller-supplied leader or plan is refused', async () => {
    const supplied = await w
      .asRun(w.leaderRun, 'team-assignments', { ...w.terms('feed'), draftId: w.draftId })
      .expect(400);
    expect(JSON.stringify(supplied.body)).toContain('draftId');
    const terms = w.terms('feed', { clientRequestId: 'req-feed-0001', capMicros: 450_000 });
    delete terms.draftId;
    delete terms.leaderKey;
    const r = await w.asRun(w.leaderRun, 'team-assignments', terms).expect(201);
    feed = ta(r);
    expect(feed).toMatchObject({
      leader: { key: 'schema' },
      child: { key: 'feed', employee: { id: w.ids.ada } },
      proposedBy: { kind: 'agent', userId: w.ids.alice, runId: w.leaderRun },
      status: 'proposed',
    });
    // Another run's envelope cannot act for this run.
    const other = await w
      .asRun(w.leaderRun, 'team-assignments', terms, w.envelope(randomUUID()))
      .expect(401);
    expect(other.body.status).toBe(401);
  });

  it('two children race for the last headroom: exactly one is admitted', async () => {
    api = ta(await w.decide(w.alice, api, 'review', { decision: 'approve' }).expect(200));
    feed = ta(await w.decide(w.alice, feed, 'review', { decision: 'approve' }).expect(200));
    expect([api.outcome, feed.outcome]).toEqual(['awaiting_admission', 'awaiting_admission']);
    const before = await counts();
    const results = await Promise.all([
      w.decide(w.alice, api, 'admission'),
      w.decide(w.alice, feed, 'admission'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const lost = results.find((r) => r.status === 409)!;
    expect(lost.body.code).toBe('team_assignment_headroom_exhausted');
    expect(lost.body.detail).toContain('has 250000 micro-dollars left');
    // Admission starts nothing: no run was created.
    const after = await counts();
    expect(after.runs).toBe(before.runs);
    expect(Number(after.admitted)).toBe(Number(before.admitted) + 1);
    const [winner, loser] = results[0]!.status === 200 ? [api, feed] : [feed, api];
    const won = ta(results.find((r) => r.status === 200)!);
    expect(won).toMatchObject({
      status: 'admitted',
      outcome: 'awaiting_run',
      admission: { reservedMicros: 450_000 },
    });
    // A duplicate admission delivery replays; a stale generation is refused.
    expect(ta(await w.decide(w.alice, won, 'admission').expect(200)).generation).toBe(
      won.generation,
    );
    await w.decide(w.alice, winner, 'removal', { reason: 'stale' }).expect(412);
    // Free the reservation; the loser then fits, and the winner's child is delegated again smaller.
    await w.decide(w.alice, won, 'removal', { reason: 'Re-split the work' }).expect(200);
    const fresh = await w.one(w.alice, loser.id);
    const admitted = ta(await w.decide(w.alice, fresh, 'admission').expect(200));
    const again = ta(
      await w.propose(w.alice, w.terms(winner.child.key, { capMicros: 200_000 })).expect(201),
    );
    const approved = ta(
      await w.decide(w.alice, again, 'review', { decision: 'approve' }).expect(200),
    );
    const second = ta(await w.decide(w.alice, approved, 'admission').expect(200));
    [api, feed] = admitted.child.key === 'api' ? [admitted, second] : [second, admitted];
    const leader = (await w.board(w.alice)).leaders.find((l) => l.key === 'schema')!;
    expect(leader.parent).toMatchObject({
      envelopeMicros: 900_000,
      parentSpentMicros: 200_000,
      childrenChargedMicros: 650_000,
      remainingMicros: 50_000,
    });
  });

  it('mail delivery and acknowledgement give no authority to start or bind a child', async () => {
    const before = await counts();
    const sent = await w
      .asRun(w.leaderRun, 'team-mail', {
        recipientKey: 'api',
        clientMessageId: 'msg-run-00001',
        body: 'Start on the API when admitted.',
      })
      .expect(201);
    const m = TeamMailMessage.parse(sent.body);
    expect(m.sender).toMatchObject({
      assignment: { key: 'schema' },
      runId: w.leaderRun,
      actingPrincipal: { id: w.ids.alice },
      authority: { kind: 'mandate', mandateId: w.mandate.id },
    });
    await w.dave.post(`/v1/team-mail/${m.id}/acknowledgement`, {}, w.h).expect(201);
    expect((await counts()).runs).toBe(before.runs);
    // Replay after a lost reply returns the original; a caller-supplied sender is refused.
    const replay = await w
      .asRun(w.leaderRun, 'team-mail', {
        recipientKey: 'api',
        clientMessageId: 'msg-run-00001',
        body: 'Start on the API when admitted.',
      })
      .expect(200);
    expect(replay.body.id).toBe(m.id);
    for (const forged of [
      { senderKey: 'feed' },
      { actingUserId: w.ids.dave },
      { draftId: w.draftId },
    ])
      await w
        .asRun(w.leaderRun, 'team-mail', {
          recipientKey: 'api',
          clientMessageId: 'msg-run-forged',
          body: 'x',
          ...forged,
        })
        .expect(400);
    // Two assignments held by ada keep separate mailboxes.
    await w
      .asRun(w.leaderRun, 'team-mail', {
        recipientKey: 'feed',
        clientMessageId: 'msg-run-00002',
        body: 'Feed side.',
      })
      .expect(201);
    expect((await w.mailbox(w.dave, 'api')).mailbox?.messages.map((x) => x.id)).toContain(m.id);
    expect((await w.mailbox(w.bob, 'feed')).mailbox?.messages.every((x) => x.id !== m.id)).toBe(
      true,
    );
  });

  it('a child steward binds one run started after admission', async () => {
    apiRun = await w.startRun('api');
    feedRun = await w.startRun('feed');
    // Only a steward of the child binds.
    const wrong = await w.decide(w.bob, api, 'child-run', { runId: apiRun }).expect(403);
    expect(wrong.body.code).toBe('team_assignment_child_steward_required');
    // Another child's run is ineligible.
    const ineligible = await w.decide(w.dave, api, 'child-run', { runId: feedRun }).expect(409);
    expect(ineligible.body.code).toBe('team_assignment_run_ineligible');
    api = ta(await w.decide(w.dave, api, 'child-run', { runId: apiRun }).expect(200));
    expect(api).toMatchObject({ outcome: 'running', run: { id: apiRun } });
    expect(ta(await w.decide(w.dave, api, 'child-run', { runId: apiRun }).expect(200)).id).toBe(
      api.id,
    );
    feed = ta(await w.decide(w.bob, feed, 'child-run', { runId: feedRun }).expect(200));
    expect(feed.run?.id).toBe(feedRun);
  });

  it('a lost heartbeat reads as timeout, distinct from failure and removal', async () => {
    await w.loseHeartbeat(feedRun);
    const f = await w.one(w.alice, feed.id);
    expect(f.outcome).toBe('timeout');
    expect(f.run?.lastHeartbeatAt).not.toBeNull();
    expect(Date.parse(f.run!.lastHeartbeatAt!)).toBeLessThan(Date.now() - 600_000);
    feed = f;
  });

  it('removal mid-run fences the removed child only; the same employee keeps the other', async () => {
    feed = ta(await w.decide(w.alice, feed, 'removal', { reason: 'Not needed' }).expect(200));
    expect(feed).toMatchObject({ status: 'ended', outcome: 'removed', end: { reason: 'removed' } });
    const fenced = await w
      .asRun(feedRun, 'team-mail', {
        recipientKey: 'api',
        clientMessageId: 'msg-feed-0001',
        body: 'Still here?',
      })
      .expect(409);
    expect(fenced.body.code).toBe('team_assignment_inactive');
    expect((await w.one(w.alice, api.id)).outcome).toBe('running');
  });

  let first: string;
  let second: string;
  it('stages successors against exact bases; two edits of one base conflict', async () => {
    const a = await w.write(apiRun, 'CREATE TABLE orders (id uuid PRIMARY KEY, total int);\n');
    const b = await w.write(apiRun, 'CREATE TABLE orders (id uuid PRIMARY KEY, sum bigint);\n');
    const outside = await w.write(apiRun, 'rm -rf /\n');
    const base = w.file.digest;
    const r1 = await w.stage(w.dave, api.id, {
      path: 'db/schema.sql',
      baseDigest: base,
      artifactId: a.artifact,
    });
    expect(r1).toMatchObject({ digest: a.digest, baseDigest: base, runId: apiRun, intact: true });
    const replay = await w.dave
      .post(
        `/v1/team-assignments/${api.id}/results`,
        { path: 'db/schema.sql', baseDigest: base, artifactId: a.artifact },
        w.h,
      )
      .expect(200);
    expect(replay.body.id).toBe(r1.id);
    const r2 = await w.stage(w.dave, api.id, {
      path: 'db/schema.sql',
      baseDigest: base,
      artifactId: b.artifact,
    });
    const out = await w.dave
      .post(
        `/v1/team-assignments/${api.id}/results`,
        { path: 'scripts/x.sh', baseDigest: null, artifactId: outside.artifact },
        w.h,
      )
      .expect(409);
    expect(out.body.code).toBe('team_assignment_result_ineligible');
    // A removed child stages nothing more.
    const late = await w.write(feedRun, 'late\n');
    await w.bob
      .post(
        `/v1/team-assignments/${feed.id}/results`,
        { path: 'db/late.sql', baseDigest: null, artifactId: late.artifact },
        w.h,
      )
      .expect(409);
    const leader = (await w.board(w.alice)).leaders.find((l) => l.key === 'schema')!;
    expect(leader.conflicts).toEqual([
      {
        path: 'db/schema.sql',
        baseDigest: base,
        resultIds: expect.arrayContaining([r1.id, r2.id]),
        resolution: null,
      },
    ]);
    first = r1.id;
    second = r2.id;
  });

  it('an independent reviewer opens each pinned result before an aggregate decision', async () => {
    const reviews = `${objectiveUrl()}/reviews`;
    const leader = (await w.board(w.bob)).leaders.find((l) => l.key === 'schema')!;
    const criteria = leader.criteria.map((criterion) => ({ criterion, met: true }));
    const body = {
      draftId: w.draftId,
      leaderKey: 'schema',
      decision: 'accepted',
      note: 'Checked the schema.',
      resultIds: [first],
      criteria,
    };
    // Self-review is refused: the author (sponsor) and a submitter.
    for (const who of [w.alice, w.dave]) {
      const self = await who.post(reviews, body, w.h).expect(403);
      expect(self.body.code).toBe('team_assignment_review_ineligible');
    }
    const unresolved = await w.bob.post(reviews, body, w.h).expect(409);
    expect(unresolved.body.code).toBe('team_assignment_conflict_unresolved');
    const resolution = TeamAssignmentResolution.parse(
      (
        await w.alice
          .post(
            `${objectiveUrl()}/resolutions`,
            {
              draftId: w.draftId,
              leaderKey: 'schema',
              path: 'db/schema.sql',
              baseDigest: w.file.digest,
              resultId: first,
            },
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(resolution.chosenResultId).toBe(first);
    await w.alice
      .post(
        `${objectiveUrl()}/resolutions`,
        {
          draftId: w.draftId,
          leaderKey: 'schema',
          path: 'db/schema.sql',
          baseDigest: w.file.digest,
          resultId: second,
        },
        w.h,
      )
      .expect(409);
    const unopened = await w.bob.post(reviews, body, w.h).expect(409);
    expect(unopened.body.code).toBe('team_assignment_result_unopened');
    const bytes = await w.bob.get(`/v1/team-assignment-results/${first}/content`, w.h).expect(200);
    expect(bytes.headers['cache-control']).toContain('no-store');
    expect(bytes.text).toContain('total int');
    const choseLoser = await w.bob.post(reviews, { ...body, resultIds: [second] }, w.h);
    expect(choseLoser.status).toBe(409);
    const review = TeamAssignmentAggregate.parse(
      (await w.bob.post(reviews, body, w.h).expect(201)).body,
    );
    expect(review).toMatchObject({
      authorId: w.ids.alice,
      reviewerId: w.ids.bob,
      decision: 'accepted',
      selection: [{ resultId: first, childKey: 'api', submittedBy: w.ids.dave }],
      conflicts: [{ path: 'db/schema.sql', chosenResultId: first, resolutionId: resolution.id }],
    });
    // The selection is immutable.
    await expect(
      w.q(`UPDATE team_assignment_reviews SET note = 'changed' WHERE id = $1`, [review.id]),
    ).rejects.toThrow();
  });

  it('stopping the parent fences descendants and reconciles them, keeping ambiguous charges', async () => {
    await w.spend(apiRun, 'settled', 50_000);
    await w.spend(apiRun, 'ambiguous', 30_000);
    const m = await w.alice.get(`/v1/mandates/${w.mandate.id}`, w.h).expect(200);
    await w.alice
      .post(
        `/v1/mandates/${w.mandate.id}/revoke`,
        { reason: 'Stop the team' },
        { ...w.h, 'If-Match': `"${m.body.version}"` },
      )
      .expect(200);
    expect((await w.one(w.alice, api.id)).outcome).toBe('parent_stopped');
    const fenced = await w
      .asRun(apiRun, 'team-mail', {
        recipientKey: 'schema',
        clientMessageId: 'msg-api-0001',
        body: 'x',
      })
      .expect(409);
    expect(['mandate_inactive', 'team_assignment_inactive']).toContain(fenced.body.code);
    const rec = TeamAssignmentReconciliation.parse(
      (
        await w.alice
          .post(
            `${objectiveUrl()}/reconciliation`,
            { draftId: w.draftId, leaderKey: 'schema' },
            w.h,
          )
          .expect(200)
      ).body,
    );
    const row = rec.reconciled.find((r) => r.assignmentId === api.id)!;
    expect(row).toMatchObject({
      outcome: 'parent_stopped',
      endReason: 'parent_stopped',
      reservedMicros: api.admission!.reservedMicros,
      settledMicros: 50_000,
      ambiguousMicros: 30_000,
      disposition: 'reconciliation_required',
    });
    // Reconciling again changes nothing.
    const again = TeamAssignmentReconciliation.parse(
      (
        await w.alice
          .post(
            `${objectiveUrl()}/reconciliation`,
            { draftId: w.draftId, leaderKey: 'schema' },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(again.delegations.find((d) => d.id === api.id)?.settlement).toEqual(
      rec.delegations.find((d) => d.id === api.id)?.settlement,
    );
    // No new delegation is admitted under a stopped parent.
    const late = await w.propose(w.alice, w.terms('api')).expect(409);
    expect(late.body.code).toBe('team_assignment_parent_inactive');
  });
});
