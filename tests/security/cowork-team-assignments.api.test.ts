import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TeamAssignment, TeamMailMessage } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { teamAssignmentWorld, type TeamAssignmentWorld } from '../support/team-assignments.js';

/**
 * Cowork 17b security negatives (ADR-0230 addendum), through real Keycloak principals and RLS
 * under app_runtime: another tenant, no membership, a suspended member, an auditor, a non-steward,
 * mismatched ids, stale generations, forged run envelopes, self-review and a sibling's mail.
 */
let w: TeamAssignmentWorld;
let a: TeamAssignment;
const ta = (r: { body: unknown }) => TeamAssignment.parse(r.body);
const url = () => `/v1/objectives/${w.objective}/team-assignments`;

beforeAll(async () => {
  w = await teamAssignmentWorld('team-assign-sec');
  a = ta(await w.propose(w.alice, w.terms('api')).expect(201));
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 17b delegation: access', () => {
  it('refuses unauthenticated callers and forged or foreign run envelopes', async () => {
    await w.api.anon.get(`${url()}?draftId=${w.draftId}`).set('X-Tenant-Id', w.tenant).expect(401);
    await w.api.anon.post(`/v1/agent-runs/${w.leaderRun}/team-assignments`, {}).expect(401);
    await w.asRun(w.leaderRun, 'team-assignments', {}, 'not-a-token').expect(401);
    await w.asRun(w.leaderRun, 'team-mail', {}, w.envelope(randomUUID())).expect(401);
  });

  it('another tenant sees and changes nothing', async () => {
    const other = await createTenant(w.bob, `ta-other-${randomUUID().slice(0, 8)}`);
    const h = { 'X-Tenant-Id': other };
    await w.bob.get(`/v1/team-assignments/${a.id}`, h).expect(404);
    await w.bob.get(`${url()}?draftId=${w.draftId}`, h).expect(404);
    await w.bob
      .post(
        `/v1/team-assignments/${a.id}/review`,
        { decision: 'approve' },
        { ...h, 'If-Match': `"${a.generation}"` },
      )
      .expect(404);
    expect((await w.one(w.alice, a.id)).status).toBe('proposed');
  });

  it('an auditor reads but cannot propose, decide, stage or open result bytes', async () => {
    expect((await w.one(w.carol, a.id)).viewer).toEqual({
      canReview: false,
      canAdmit: false,
      canRemove: false,
      canBind: false,
      canStage: false,
    });
    await w.propose(w.carol, w.terms('feed')).expect(403);
    await w.decide(w.carol, a, 'review', { decision: 'approve' }).expect(403);
    await w.carol
      .post(
        `${url()}/reviews`,
        {
          draftId: w.draftId,
          leaderKey: 'schema',
          decision: 'returned',
          note: 'x',
          resultIds: [randomUUID()],
          criteria: [],
        },
        w.h,
      )
      .expect(403);
  });

  it('only a leader steward proposes and only the sponsor or an owner or admin decides', async () => {
    const notLeader = await w.propose(w.dave, w.terms('feed')).expect(403);
    expect(notLeader.body.code).toBe('team_assignment_leader_required');
    const notSponsor = await w.decide(w.dave, a, 'review', { decision: 'approve' }).expect(403);
    expect(notSponsor.body.code).toBe('team_assignment_authority_required');
    await w.decide(w.bob, a, 'admission').expect(403);
  });

  it('refuses mismatched ids: the leader as its own child, keys outside the plan, another objective', async () => {
    await w.propose(w.alice, w.terms('schema')).expect(400);
    await w.propose(w.alice, w.terms('nope')).expect(404);
    await w.propose(w.alice, { ...w.terms('api'), draftId: randomUUID() }).expect(404);
    await w.alice
      .post(`/v1/objectives/${randomUUID()}/team-assignments`, w.terms('api'), w.h)
      .expect(404);
    await w.propose(w.alice, { ...w.terms('api'), employeeId: w.ids.ada }).expect(400);
    await w.decide(w.alice, a, 'child-run', { runId: randomUUID() }).expect(409);
  });

  it('stale generations and missing If-Match are refused', async () => {
    const approved = ta(await w.decide(w.alice, a, 'review', { decision: 'approve' }).expect(200));
    await w.decide(w.alice, a, 'admission').expect(412);
    await w.alice.post(`/v1/team-assignments/${a.id}/admission`, {}, w.h).expect(428);
    a = approved;
  });

  it('a suspended sponsor decides nothing', async () => {
    const version = async () =>
      (
        await w.q<{ version: number }>(
          `SELECT version FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
          [w.tenant, w.ids.dave],
        )
      )[0]!.version;
    // dave steers the child; suspended, he cannot bind or read the delegation.
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
    await w.dave.get(`/v1/team-assignments/${a.id}`, w.h).expect(404);
    await w.decide(w.dave, a, 'child-run', { runId: randomUUID() }).expect(404);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
  });

  it("a sibling child steward cannot read another assignment's mail sent by the leader run", async () => {
    const sent = TeamMailMessage.parse(
      (
        await w
          .asRun(w.leaderRun, 'team-mail', {
            recipientKey: 'api',
            clientMessageId: 'msg-sec-run-01',
            body: 'API only.',
          })
          .expect(201)
      ).body,
    );
    // bob stewards feed (the same employee's other assignment); he reads nothing of api's mail.
    await w.bob.get(`/v1/team-mail/${sent.id}`, w.h).expect(404);
    await w.bob.get(`/v1/objectives/${w.objective}/team-mail?assignment=api`, w.h).expect(403);
    await w.dave.get(`/v1/team-mail/${sent.id}`, w.h).expect(200);
  });

  it("a run that is not its assignment's mandated run cannot send or propose", async () => {
    const run = await w.startRun('api');
    const mail = await w
      .asRun(run, 'team-mail', {
        recipientKey: 'feed',
        clientMessageId: 'msg-sec-run-02',
        body: 'x',
      })
      .expect(403);
    expect(mail.body.code).toBe('team_mail_sender_unauthorized');
    const terms = w.terms('feed');
    delete terms.draftId;
    delete terms.leaderKey;
    const proposal = await w.asRun(run, 'team-assignments', terms).expect(403);
    expect(proposal.body.code).toBe('team_assignment_leader_required');
  });

  it('as app_runtime, a person cannot forge a delegation change or an agent envelope', async () => {
    const attempt = async (sql: string, values: unknown[]) => {
      const c = new pg.Client({ connectionString: w.db.runtimeUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `SELECT set_config('app.user_id',$1,true), set_config('app.tenant_id',$2,true)`,
          [w.ids.dave, w.tenant],
        );
        return await c.query(sql, values);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    // dave stewards the child but neither sponsors the parent nor administers the tenant.
    const ended = await attempt(
      `UPDATE team_assignments SET status = 'ended', end_reason = 'removed', ended_by = $2, ended_at = now()
        WHERE id = $1`,
      [a.id, w.ids.dave],
    ).catch((e: Error) => e);
    expect(ended instanceof Error || ended.rowCount === 0).toBe(true);
    await expect(
      attempt(
        `INSERT INTO team_mail_envelopes (tenant_id, company_id, project_id, objective_id, draft_id,
           sender_key, sender_task_id, recipient_key, recipient_task_id, acting_user_id,
           acting_membership_version, authority_kind, authority_mandate_id, client_message_id,
           request_digest, body, sender_run_id)
         VALUES ($1,$2,$3,$4,$5,'schema',$6,'api',$7,$8,1,'mandate',$9,'msg-forged-run',$10,'x',$11)`,
        [
          w.tenant,
          w.p.company,
          w.p.commerceProject,
          w.objective,
          w.draftId,
          w.tasks.schema,
          w.tasks.api,
          w.ids.alice,
          w.mandate.id,
          `sha256:${'0'.repeat(64)}`,
          w.leaderRun,
        ],
      ),
    ).rejects.toThrow();
  });
});
