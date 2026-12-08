import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import { QueuedDraftResult, type QueuedDraft, type SessionTurnIdentity } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { queueWorld, type QueueWorld } from '../support/draft-queue.js';

/**
 * Cowork 14d (ADR-0242) security: a person's queue is theirs alone; sending needs the right
 * role; an interjection reaches only the turn it names; only that turn's authenticated backend
 * records a delivery. Real PostgreSQL (RLS as app_runtime), Keycloak tokens and the Rust API.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: QueueWorld;
let mine: QueuedDraft;
let t: SessionTurnIdentity;
let tb: SessionTurnIdentity;
const q$ = (sid: string) => `/v1/cowork-sessions/${sid}/draft-queue`;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await queueWorld(api, db, 'queue-sec');
  t = await w.turn(w.ids.a!, await w.readyTask(w.p.analyticsProject, 'Summarize the funnel'));
  tb = await w.turn(w.ids.b!, await w.readyTask(w.p.commerceProject, 'Rank markets'));
  await w.fetched(t.runId);
  await w.fetched(tb.runId);
  mine = (
    await w.queued(w.alice, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: 0,
      body: 'Private note to self.',
      deliveryMode: 'queue',
    })
  ).draft;
}, 120_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('who reads and changes a queue', () => {
  it('a participant never reads or touches another person’s drafts', async () => {
    const q = await w.queue(w.dave, w.ids.a!);
    expect(q.items).toEqual([]);
    for (const r of [
      await w.dave.patch(
        `${q$(w.ids.a!)}/${mine.id}`,
        { body: 'x' },
        { ...w.h, 'If-Match': '"1"' },
      ),
      await w.dave.delete(`${q$(w.ids.a!)}/${mine.id}`, { ...w.h, 'If-Match': '"1"' }),
      await w.submit(w.dave, w.ids.a!, mine.id, { expectedRevision: 1, sessionRevision: 1 }),
    ])
      expect(r.status).toBe(404);
    // Reordering cannot name another person's draft either.
    const order = await w.dave.put(
      `${q$(w.ids.a!)}/order`,
      { expectedRevision: q.revision, order: [mine.id] },
      w.h,
    );
    expect(order.status).toBe(400);
    // Under RLS as app_runtime the row does not exist for dave.
    const rows = await asRuntime(db.runtimeUrl, { userId: w.ids.dave, tenantId: w.tenant }, (c) =>
      c.query(`SELECT id FROM cowork_session_queued_drafts`),
    );
    expect(rows.rows).toEqual([]);
  });

  it('another tenant, a non-member and a session not shared with you see nothing', async () => {
    expect((await w.bob.get(q$(w.ids.a!), w.bh)).status).toBe(404);
    expect([403, 404]).toContain((await w.bob.get(q$(w.ids.a!), w.h)).status);
    // dave has no role on session B.
    expect((await w.dave.get(q$(w.ids.b!), w.h)).status).toBe(404);
    const add = await w.add(w.dave, w.ids.b!, {
      clientSendId: randomUUID(),
      expectedRevision: 0,
      body: 'x',
      deliveryMode: 'queue',
    });
    expect(add.status).toBe(404);
  });

  it('an auditor reads their own empty queue but cannot queue, send or interject', async () => {
    expect((await w.queue(w.carol, w.ids.a!)).items).toEqual([]);
    const add = await w.add(w.carol, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: 0,
      body: 'x',
      deliveryMode: 'queue',
    });
    expect(add.status).toBe(403);
    const direct = await w.carol.post(
      `/v1/cowork-sessions/${w.ids.a}/turns/${t.turnId}/interjections`,
      { clientSendId: randomUUID(), body: 'x', runId: t.runId, toolRevision: t.toolRevision },
      w.h,
    );
    expect(direct.status).toBe(403);
  });

  it('mismatched session, draft and turn ids are refused', async () => {
    // A draft of session A under session B's path.
    expect(
      (
        await w.alice.patch(
          `${q$(w.ids.b!)}/${mine.id}`,
          { body: 'x' },
          { ...w.h, 'If-Match': '"1"' },
        )
      ).status,
    ).toBe(404);
    // A target that names another session, or another session's turn under this one.
    const q = await w.queue(w.alice, w.ids.a!);
    const other = await w.add(w.alice, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: q.revision,
      body: 'x',
      deliveryMode: 'interject',
      target: tb,
    });
    expect(other.status).toBe(400);
    const smuggled = await w.add(w.alice, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: q.revision,
      body: 'x',
      deliveryMode: 'interject',
      target: { ...tb, sessionId: w.ids.a },
    });
    expect(smuggled.status).toBe(412);
    expect(smuggled.body.code).toBe('session_interjection_target_stale');
    const crossed = await w.alice.post(
      `/v1/cowork-sessions/${w.ids.a}/turns/${tb.turnId}/interjections`,
      { clientSendId: randomUUID(), body: 'x', runId: tb.runId, toolRevision: tb.toolRevision },
      w.h,
    );
    expect(crossed.status).toBe(412);
    // A stale tool revision of the right turn.
    const stale = await w.add(w.alice, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: q.revision,
      body: 'x',
      deliveryMode: 'interject',
      target: { ...t, toolRevision: `sha256:${'9'.repeat(64)}` },
    });
    expect(stale.status).toBe(412);
    // Unknown fields (a caller-chosen owner) are refused.
    const extra = await w.add(w.alice, w.ids.a!, {
      clientSendId: randomUUID(),
      expectedRevision: q.revision,
      body: 'x',
      deliveryMode: 'queue',
      userId: w.ids.dave,
    });
    expect(extra.status).toBe(400);
  });

  it('losing the session role or the membership hides the queue', async () => {
    const d = (
      await w.queued(w.dave, w.ids.a!, {
        clientSendId: randomUUID(),
        expectedRevision: 0,
        body: 'Dave’s note.',
        deliveryMode: 'queue',
      })
    ).draft;
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [w.ids.dave, w.tenant],
    );
    expect([403, 404]).toContain((await w.dave.get(q$(w.ids.a!), w.h)).status);
    await db.su.query(
      `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
      [w.ids.dave, w.tenant],
    );
    expect((await w.queue(w.dave, w.ids.a!)).items.map((x) => x.id)).toEqual([d.id]);
    await db.su.query(
      `DELETE FROM cowork_session_participants WHERE session_id = $1 AND user_id = $2`,
      [w.ids.a, w.ids.dave],
    );
    expect((await w.dave.get(q$(w.ids.a!), w.h)).status).toBe(404);
    expect(
      (await w.submit(w.dave, w.ids.a!, d.id, { expectedRevision: 1, sessionRevision: 1 })).status,
    ).toBe(404);
  });
});

describe('delivery facts belong to the turn backend', () => {
  it('needs the run envelope of the named turn', async () => {
    const q = await w.queue(w.alice, w.ids.a!);
    const d = QueuedDraftResult.parse(
      (
        await w.add(w.alice, w.ids.a!, {
          clientSendId: randomUUID(),
          expectedRevision: q.revision,
          body: 'Only for this turn.',
          deliveryMode: 'interject',
          target: t,
        })
      ).body,
    ).draft;
    await w.submit(w.alice, w.ids.a!, d.id, { expectedRevision: 1 }).expect(201);
    // No envelope, a forged one, one for another run, one for another tenant.
    expect((await api.anon.get(`/v1/agent-runs/${t.runId}/interjections`)).status).toBe(401);
    const forged = signEnvelope(
      { runId: t.runId, tenantId: w.tenant, exp: Math.floor(Date.now() / 1000) + 600 },
      'not-the-key-0123456789abcdef0123456789',
    );
    expect((await w.asRun(t.runId, forged).fetch()).status).toBe(401);
    expect((await w.asRun(t.runId, w.envelope(tb.runId)).fetch()).status).toBe(401);
    const foreign = await w.asRun(t.runId, w.envelope(t.runId, randomUUID())).fetch();
    expect(foreign.status === 200 ? foreign.body.items : []).toEqual([]);
    // Another turn's run cannot fetch or acknowledge it.
    expect((await w.fetched(tb.runId)).items).toEqual([]);
    const fetched = await w.fetched(t.runId);
    expect(fetched.items.map((i) => i.id)).toContain(d.id);
    const byOther = await w
      .asRun(tb.runId)
      .ack(d.id, { payloadDigest: d.payloadDigest, outcome: 'delivered' });
    expect(byOther.status).toBe(404);
    // A person cannot record a delivery outcome directly, even on their own row.
    await expect(
      asRuntime(db.runtimeUrl, { userId: w.ids.alice, tenantId: w.tenant }, (c) =>
        c.query(`UPDATE cowork_session_queued_drafts SET state = 'acknowledged' WHERE id = $1`, [
          d.id,
        ]),
      ),
    ).rejects.toThrow();
    await expect(
      asRuntime(db.runtimeUrl, { userId: w.ids.alice, tenantId: w.tenant }, (c) =>
        c.query(`UPDATE cowork_session_queued_drafts SET state = 'queued' WHERE id = $1`, [d.id]),
      ),
    ).rejects.toThrow(/fetched interjection/);
    // And a fetched interjection in flight cannot be removed.
    const del = await w.alice.delete(`${q$(w.ids.a!)}/${d.id}`, { ...w.h, 'If-Match': '"2"' });
    expect(del.status).toBe(409);
  });
});
