import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TeamBoard, TeamMailMessage } from '@aicos/contracts';
import { teamMailWorld, type TeamMailWorld } from '../support/team-mail.js';

/**
 * Cowork 17a (docs/design/cowork/BATCH4.md §17a, ADR-0230): recipient-bound team mail. Sends,
 * replays, acknowledgements and attachment reads go through the native API with real Keycloak
 * tokens and PostgreSQL RLS under app_runtime. The world is in tests/support/team-mail.ts.
 */
let w: TeamMailWorld;
const counts = async () =>
  (
    await w.q<{ runs: string; approvals: string; charges: string }>(
      `SELECT (SELECT count(*) FROM agent_runs) AS runs,
              (SELECT count(*) FROM approval_requests) AS approvals,
              (SELECT count(*) FROM model_spend_reservations) AS charges`,
    )
  )[0];

beforeAll(async () => {
  w = await teamMailWorld('team-mail');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 17a team mail', () => {
  let first: TeamMailMessage;

  it('delivers one message and one pinned result to the intended assignment', async () => {
    const r = await w
      .send(w.alice, {
        senderKey: 'schema',
        recipientKey: 'api',
        clientMessageId: 'msg-api-0001',
        body: 'The orders schema is ready; please build on it.',
        attachments: [{ kind: 'run_file', runId: w.file.run, seq: w.file.seq }],
      })
      .expect(201);
    first = TeamMailMessage.parse(r.body);
    expect(first).toMatchObject({
      draftId: w.draftId,
      sender: {
        assignment: { key: 'schema', taskId: w.tasks.schema },
        actingPrincipal: { type: 'user', id: w.ids.alice },
        authority: { kind: 'membership', mandateId: null, status: 'current' },
      },
      recipient: {
        assignment: { key: 'api', taskId: w.tasks.api },
        employee: { id: w.ids.ada },
      },
      sequence: 1,
      delivery: { state: 'delivered', reason: null },
      status: 'delivered',
      acknowledgement: null,
      attachments: [
        {
          position: 0,
          kind: 'run_file',
          artifactId: w.file.artifact,
          runId: w.file.run,
          seq: w.file.seq,
          path: w.file.path,
          revision: `run:${w.file.run}@${w.file.seq}`,
          digest: w.file.digest,
          access: 'available',
          revocation: null,
        },
      ],
      viewer: { isSender: true, isRecipient: false, canAcknowledge: false },
    });
    // The recipient steward reads it in the api mailbox, and can acknowledge.
    const box = await w.mailbox(w.dave, 'api');
    expect(box.mailbox?.messages.map((m) => m.id)).toEqual([first.id]);
    expect(box.mailbox?.messages[0]?.viewer).toMatchObject({
      isRecipient: true,
      canAcknowledge: true,
    });
    expect(box.assignments.find((a) => a.key === 'api')).toMatchObject({
      actsFor: true,
      unacknowledged: 1,
    });
    expect(box.assignments.find((a) => a.key === 'feed')).toMatchObject({
      actsFor: false,
      unacknowledged: null,
    });
  });

  it('opens the attachment through a fresh authorized read, never cached', async () => {
    const r = await w.dave
      .get(`/v1/team-mail/${first.id}/attachments/0`, w.h)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((r.body as Buffer).toString()).toBe(w.file.text);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(r.headers['content-security-policy']).toContain('sandbox');
  });

  it('a retry returns the original delivery; another body under the key is refused', async () => {
    const again = await w
      .send(w.alice, {
        senderKey: 'schema',
        recipientKey: 'api',
        clientMessageId: 'msg-api-0001',
        body: 'The orders schema is ready; please build on it.',
        attachments: [{ kind: 'run_file', runId: w.file.run, seq: w.file.seq }],
      })
      .expect(200);
    expect(again.body.id).toBe(first.id);
    const changed = await w
      .send(w.alice, {
        senderKey: 'schema',
        recipientKey: 'api',
        clientMessageId: 'msg-api-0001',
        body: 'Actually, wait for v3.',
      })
      .expect(409);
    expect(changed.body.code).toBe('team_mail_key_reused');
    const rows = await w.q<{ n: string }>(
      `SELECT count(*) AS n FROM team_mail_envelopes e JOIN team_mail_deliveries d ON d.envelope_id = e.id
        WHERE e.client_message_id = 'msg-api-0001'`,
    );
    expect(Number(rows[0]!.n)).toBe(1);
  });

  it('keeps two assignments held by the same employee in separate mailboxes', async () => {
    const toFeed = TeamMailMessage.parse(
      (
        await w
          .send(w.alice, {
            senderKey: 'schema',
            recipientKey: 'feed',
            clientMessageId: 'msg-feed-0001',
            body: 'The feed can read orders now.',
          })
          .expect(201)
      ).body,
    );
    expect(toFeed.recipient.employee?.id).toBe(w.ids.ada);
    expect(toFeed.sequence).toBe(1);
    expect((await w.mailbox(w.bob, 'feed')).mailbox?.messages.map((m) => m.id)).toEqual([
      toFeed.id,
    ]);
    expect((await w.mailbox(w.dave, 'api')).mailbox?.messages.map((m) => m.id)).toEqual([first.id]);
  });

  it('only the recipient acknowledges; a repeat returns the same receipt', async () => {
    const before = await counts();
    await w.dave.get(`/v1/team-mail/${first.id}`, w.h).expect(200);
    const ack = TeamMailMessage.parse(
      (await w.dave.post(`/v1/team-mail/${first.id}/acknowledgement`, {}, w.h).expect(201)).body,
    );
    expect(ack).toMatchObject({ status: 'acknowledged', acknowledgement: { by: w.ids.dave } });
    const again = TeamMailMessage.parse(
      (await w.dave.post(`/v1/team-mail/${first.id}/acknowledgement`, {}, w.h).expect(200)).body,
    );
    expect(again.acknowledgement).toEqual(ack.acknowledgement);
    const sender = await w.alice
      .post(`/v1/team-mail/${first.id}/acknowledgement`, {}, w.h)
      .expect(403);
    expect(sender.body.code).toBe('team_mail_recipient_required');
    // Reading and acknowledging mail started, charged and approved nothing.
    expect(await counts()).toEqual(before);
  });

  it('orders deliveries per mailbox, including concurrent sends', async () => {
    const sends = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        w.send(w.alice, {
          senderKey: 'schema',
          recipientKey: 'api',
          clientMessageId: `msg-burst-000${i}`,
          body: `Burst ${i}`,
        }),
      ),
    );
    expect(sends.map((s) => s.status)).toEqual([201, 201, 201, 201]);
    expect(sends.map((s) => s.body.sequence as number).sort()).toEqual([2, 3, 4, 5]);
    // The same client id raced: exactly one envelope and one delivery.
    const race = await Promise.all(
      [0, 1, 2].map(() =>
        w.send(w.alice, {
          senderKey: 'schema',
          recipientKey: 'api',
          clientMessageId: 'msg-race-0001',
          body: 'Once only',
        }),
      ),
    );
    expect(race.map((s) => s.status).sort()).toEqual([200, 200, 201]);
    expect(new Set(race.map((s) => s.body.id)).size).toBe(1);
    const page = await w.mailbox(w.dave, 'api');
    expect(page.mailbox?.messages.map((m) => m.sequence)).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it('records closed or unheld assignments as undelivered', async () => {
    for (const [key, reason] of [
      ['closed', 'assignment_closed'],
      ['orphan', 'no_employee'],
    ] as const) {
      const m = TeamMailMessage.parse(
        (
          await w
            .send(w.alice, {
              senderKey: 'schema',
              recipientKey: key,
              clientMessageId: `msg-${key}-0001`,
              body: 'Anyone there?',
            })
            .expect(201)
        ).body,
      );
      expect(m).toMatchObject({
        status: 'undelivered',
        delivery: { state: 'undelivered', reason },
      });
      const r = await w.dave.post(`/v1/team-mail/${m.id}/acknowledgement`, {}, w.h).expect(409);
      expect(r.body.code).toBe('team_mail_undelivered');
    }
  });

  it('revoking an attachment blocks its bytes without altering the delivery', async () => {
    const m = TeamMailMessage.parse(
      (
        await w
          .send(w.alice, {
            senderKey: 'schema',
            recipientKey: 'api',
            clientMessageId: 'msg-revoke-0001',
            body: 'Draft attached.',
            attachments: [{ kind: 'artifact', artifactId: w.file.artifact }],
          })
          .expect(201)
      ).body,
    );
    await w.dave.get(`/v1/team-mail/${m.id}/attachments/0`, w.h).expect(200);
    const delivery = await w.q(`SELECT * FROM team_mail_deliveries WHERE envelope_id = $1`, [m.id]);
    const revoked = TeamMailMessage.parse(
      (
        await w.alice
          .post(`/v1/team-mail/${m.id}/attachments/0/revocation`, { reason: 'Superseded' }, w.h)
          .expect(201)
      ).body,
    );
    expect(revoked.attachments[0]).toMatchObject({
      access: 'revoked',
      revocation: { reason: 'Superseded' },
      digest: w.file.digest,
      revision: `artifact:${w.file.artifact}`,
    });
    await w.alice
      .post(`/v1/team-mail/${m.id}/attachments/0/revocation`, { reason: 'Again' }, w.h)
      .expect(200);
    const r = await w.dave.get(`/v1/team-mail/${m.id}/attachments/0`, w.h).expect(409);
    expect(r.body.code).toBe('team_mail_attachment_revoked');
    expect(await w.q(`SELECT * FROM team_mail_deliveries WHERE envelope_id = $1`, [m.id])).toEqual(
      delivery,
    );
    const after = await w.message(w.dave, m.id);
    expect(after).toMatchObject({ status: 'delivered', delivery: { state: 'delivered' } });
    // The recipient cannot revoke what it did not send.
    const own = await w.dave
      .post(`/v1/team-mail/${m.id}/attachments/0/revocation`, { reason: 'x' }, w.h)
      .expect(403);
    expect(own.body.code).toBe('team_mail_sender_unauthorized');
  });

  it('keeps board reads and activity free of bodies and private filenames', async () => {
    const board = TeamBoard.parse(
      (await w.carol.get(`/v1/objectives/${w.objective}/team-board`, w.h).expect(200)).body,
    );
    const text = JSON.stringify(board);
    expect(text).not.toContain('orders schema is ready');
    expect(text).not.toContain(w.file.path);
    const activity = await w.q<{ t: string }>(
      `SELECT event_metadata::text AS t FROM audit_events WHERE resource_type = 'team_mail'
       UNION ALL SELECT payload::text FROM outbox_events WHERE aggregate_type = 'team_mail'`,
    );
    expect(activity.length).toBeGreaterThan(0);
    for (const { t } of activity) {
      expect(t).not.toContain('orders schema is ready');
      expect(t).not.toContain(w.file.path);
    }
  });

  it('envelopes, deliveries and attachments are append-only', async () => {
    for (const table of ['team_mail_envelopes', 'team_mail_deliveries', 'team_mail_attachments'])
      await expect(w.q(`UPDATE ${table} SET tenant_id = tenant_id`)).rejects.toThrow();
  });
});
