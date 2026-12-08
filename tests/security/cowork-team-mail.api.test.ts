import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Objective, RunMandate, Task, TeamMailMessage } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { teamMailWorld, type TeamMailWorld } from '../support/team-mail.js';

/**
 * Cowork 17a security negatives (ADR-0230). Mail reaches only the people who act for the
 * addressed assignment, through real Keycloak principals and RLS under app_runtime: a sibling
 * recipient (same employee, other assignment), a board observer, an auditor, a foreign tenant, a
 * suspended member and a revoked steward all see nothing, and a lapsed sender authority blocks
 * attachment bytes without altering the delivery.
 */
let w: TeamMailWorld;
let toApi: TeamMailMessage;
const ifm = (v: number) => ({ ...w.h, 'If-Match': `"${v}"` });
const task = async (id: string) =>
  Task.parse((await w.alice.get(`/v1/tasks/${id}`, w.h).expect(200)).body.task);
const reviewer = async (key: string, user: string) =>
  w.alice
    .patch(
      `/v1/tasks/${w.tasks[key]}`,
      { reviewerUserId: user },
      ifm((await task(w.tasks[key]!)).version),
    )
    .expect(200);
const msg = (over: Record<string, unknown> = {}) => ({
  senderKey: 'schema',
  recipientKey: 'api',
  clientMessageId: `msg-${randomUUID()}`,
  body: 'Private plan detail.',
  ...over,
});

beforeAll(async () => {
  w = await teamMailWorld('team-mail-sec');
  toApi = TeamMailMessage.parse(
    (
      await w
        .send(
          w.alice,
          msg({
            clientMessageId: 'msg-sec-00001',
            attachments: [{ kind: 'run_file', runId: w.file.run, seq: w.file.seq }],
          }),
        )
        .expect(201)
    ).body,
  );
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 17a team mail: access', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(`/v1/team-mail/${toApi.id}`, w.h).expect(401);
    await w.api.anon.post(w.url, { draftId: w.draftId, ...msg() }, w.h).expect(401);
  });

  it('a sibling recipient held by the same employee sees nothing of another mailbox', async () => {
    const r = await w.bob.get(`${w.url}?assignment=api`, w.h).expect(403);
    expect(r.body.code).toBe('team_mail_recipient_required');
    await w.bob.get(`/v1/team-mail/${toApi.id}`, w.h).expect(404);
    await w.bob.get(`/v1/team-mail/${toApi.id}/attachments/0`, w.h).expect(404);
    await w.bob.post(`/v1/team-mail/${toApi.id}/acknowledgement`, {}, w.h).expect(404);
    const mine = await w.mailbox(w.bob, 'feed');
    expect(mine.mailbox?.messages).toEqual([]);
  });

  it('a board observer (auditor) reads the board but no mail, and cannot send', async () => {
    const list = await w.mailbox(w.carol);
    expect(list.assignments.every((a) => !a.actsFor && a.unacknowledged === null)).toBe(true);
    expect(list.viewer.canSend).toBe(false);
    await w.carol.get(`${w.url}?assignment=api`, w.h).expect(403);
    await w.carol.get(`/v1/team-mail/${toApi.id}`, w.h).expect(404);
    await w.carol.get(`/v1/team-mail/${toApi.id}/attachments/0`, w.h).expect(404);
    await w.send(w.carol, msg()).expect(403);
  });

  it('only a steward of the sender assignment sends for it', async () => {
    const r = await w.send(w.dave, msg({ senderKey: 'feed' })).expect(403);
    expect(r.body.code).toBe('team_mail_sender_unauthorized');
    const count = await w.q<{ n: string }>(`SELECT count(*) AS n FROM team_mail_envelopes`);
    expect(Number(count[0]!.n)).toBe(1);
  });

  it('refuses another tenant, another objective and keys outside the plan', async () => {
    const foreign = await createTenant(w.bob, `team-mail-foreign-${Date.now()}`);
    const fh = { 'X-Tenant-Id': foreign };
    await w.bob.get(`/v1/team-mail/${toApi.id}`, fh).expect(404);
    await w.bob.get(`${w.url}`, fh).expect(404);
    await w.bob.post(w.url, { draftId: w.draftId, ...msg() }, fh).expect(404);
    const other = Objective.parse(
      (
        await w.alice
          .post(`/v1/companies/${w.p.company}/objectives`, { title: 'Other goal' }, w.h)
          .expect(201)
      ).body,
    ).id;
    await w.alice
      .post(`/v1/objectives/${other}/team-mail`, { draftId: w.draftId, ...msg() }, w.h)
      .expect(404);
    await w.alice.get(`/v1/objectives/${other}/team-mail?draftId=${w.draftId}`, w.h).expect(404);
    await w.send(w.alice, msg({ recipientKey: 'nowhere' })).expect(404);
    await w.alice.get(`${w.url}?assignment=nowhere`, w.h).expect(404);
    await w.send(w.alice, msg({ draftId: randomUUID() })).expect(404);
  });

  it('attaches only bytes the sender assignment produced, and related approvals of its runs', async () => {
    const elsewhere = (
      await w.q<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
         VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,1,'x') RETURNING id`,
        [
          w.tenant,
          w.p.company,
          `sha256:${'2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'}`,
        ],
      )
    )[0]!.id;
    for (const attachments of [
      [{ kind: 'artifact', artifactId: elsewhere }],
      [{ kind: 'artifact', artifactId: randomUUID() }],
      [{ kind: 'run_file', runId: w.file.run, seq: w.file.seq + 1 }],
    ]) {
      const r = await w.send(w.alice, msg({ attachments })).expect(409);
      expect(r.body.code).toBe('team_mail_reference_ineligible');
    }
    // The feed's steward cannot attach the schema run's output.
    const r = await w
      .send(
        w.bob,
        msg({
          senderKey: 'feed',
          attachments: [{ kind: 'artifact', artifactId: w.file.artifact }],
        }),
      )
      .expect(409);
    expect(r.body.code).toBe('team_mail_reference_ineligible');
    const a = await w.send(w.alice, msg({ relatedApprovalId: randomUUID() })).expect(409);
    expect(a.body.code).toBe('team_mail_reference_ineligible');
  });

  it('validates mailbox paging and positions strictly', async () => {
    await w.dave.get(`${w.url}?before=3`, w.h).expect(400);
    await w.dave.get(`${w.url}?assignment=api&before=0`, w.h).expect(400);
    await w.dave.get(`/v1/team-mail/${toApi.id}/attachments/9`, w.h).expect(400);
    await w.dave.get(`/v1/team-mail/${toApi.id}/attachments/3`, w.h).expect(404);
  });

  it('a revoked steward loses the mailbox and replays are refused after revocation', async () => {
    await reviewer('api', w.ids.bob!);
    await w.dave.get(`/v1/team-mail/${toApi.id}`, w.h).expect(404);
    await w.dave.get(`${w.url}?assignment=api`, w.h).expect(403);
    await w.dave.post(`/v1/team-mail/${toApi.id}/acknowledgement`, {}, w.h).expect(404);
    // The new steward sees the same delivery, unchanged.
    expect((await w.message(w.bob, toApi.id)).delivery).toEqual(toApi.delivery);
    await reviewer('api', w.ids.dave!);
    // The sender stops acting for schema: a replay of its earlier send is refused.
    await reviewer('schema', w.ids.dave!);
    const replay = await w
      .send(
        w.alice,
        msg({
          clientMessageId: 'msg-sec-00001',
          attachments: [{ kind: 'run_file', runId: w.file.run, seq: w.file.seq }],
        }),
      )
      .expect(403);
    expect(replay.body.code).toBe('team_mail_sender_unauthorized');
    await reviewer('schema', w.ids.alice!);
  });

  it('a suspended member reads nothing', async () => {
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
        {
          'If-Match': `"${await version()}"`,
        },
      )
      .expect(200);
    await w.dave.get(`/v1/team-mail/${toApi.id}`, w.h).expect(404);
    await w.dave.get(`/v1/team-mail/${toApi.id}/attachments/0`, w.h).expect(404);
    await w.dave.post(`/v1/team-mail/${toApi.id}/acknowledgement`, {}, w.h).expect(404);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        {
          'If-Match': `"${await version()}"`,
        },
      )
      .expect(200);
    await w.dave.get(`/v1/team-mail/${toApi.id}`, w.h).expect(200);
  });

  it('a revoked parent mandate blocks attachment bytes without altering the delivery', async () => {
    const mandate = RunMandate.parse(
      (
        await w.alice
          .post(
            `/v1/tasks/${w.tasks.schema}/mandates`,
            {
              agentId: w.ids.ada,
              reviewerAgentId: w.ids.rex,
              permittedOperations: ['implement', 'request_review'],
              budgetMicros: 900_000,
              reviewShareMicros: 300_000,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
            { ...w.h, 'Idempotency-Key': randomUUID() },
          )
          .expect(201)
      ).body,
    );
    const m = TeamMailMessage.parse(
      (
        await w
          .send(w.alice, msg({ attachments: [{ kind: 'artifact', artifactId: w.file.artifact }] }))
          .expect(201)
      ).body,
    );
    expect(m.sender.authority).toMatchObject({ kind: 'mandate', mandateId: mandate.id });
    await w.dave.get(`/v1/team-mail/${m.id}/attachments/0`, w.h).expect(200);
    const delivery = await w.q(`SELECT * FROM team_mail_deliveries WHERE envelope_id = $1`, [m.id]);
    await w.alice
      .post(`/v1/mandates/${mandate.id}/revoke`, { reason: 'Scope changed' }, ifm(mandate.version))
      .expect(200);
    const r = await w.dave.get(`/v1/team-mail/${m.id}/attachments/0`, w.h).expect(409);
    expect(r.body.code).toBe('team_mail_authority_expired');
    const after = await w.message(w.dave, m.id);
    expect(after).toMatchObject({
      status: 'authority_expired',
      sender: { authority: { status: 'expired' } },
      attachments: [{ access: 'authority_expired' }],
    });
    expect(await w.q(`SELECT * FROM team_mail_deliveries WHERE envelope_id = $1`, [m.id])).toEqual(
      delivery,
    );
  });

  it('as app_runtime, another member cannot read the mail or forge a sender', async () => {
    const c = new pg.Client({ connectionString: w.db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id',$1,true), set_config('app.tenant_id',$2,true)`,
        [w.ids.bob, w.tenant],
      );
      const seen = await c.query(
        `SELECT count(*)::int AS n FROM team_mail_envelopes WHERE id = $1`,
        [toApi.id],
      );
      expect(seen.rows[0].n).toBe(0);
      await expect(
        c.query(
          `INSERT INTO team_mail_envelopes (tenant_id, company_id, project_id, objective_id, draft_id,
             sender_key, sender_task_id, recipient_key, recipient_task_id, acting_user_id,
             acting_membership_version, authority_kind, client_message_id, request_digest, body)
           VALUES ($1,$2,$3,$4,$5,'schema',$6,'api',$7,$8,1,'membership','msg-forged-01',$9,'x')`,
          [
            w.tenant,
            w.p.company,
            w.p.commerceProject,
            w.objective,
            w.draftId,
            w.tasks.schema,
            w.tasks.api,
            w.ids.alice,
            `sha256:${'0'.repeat(64)}`,
          ],
        ),
      ).rejects.toThrow();
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  });
});
