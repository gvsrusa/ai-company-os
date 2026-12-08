import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  CoworkSessionDetail,
  InvitationCreated,
  SessionAppended,
  SessionDraft,
  SessionMessagePage,
  SessionRecent,
  Task,
  interveningAfter,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 14 (ADR-0228): two independent, project-scoped sessions per person. Everything is
 * created through the public API with real tokens and real RLS. The superuser only ages
 * `last_used_at`, places a hold and re-inserts a purged row to stand in for a backup restore.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const create = async (who: ApiClient, project: string, title: string, client = randomUUID()) =>
  CoworkSessionCreated.parse(
    (
      await who
        .post(`/v1/projects/${project}/cowork-sessions`, { title, clientSessionId: client }, h)
        .expect(201)
    ).body,
  ).session;
const send = (who: ApiClient, session: string, body: Record<string, unknown>) =>
  who.post(`/v1/cowork-sessions/${session}/messages`, body, h);
const appendOk = async (who: ApiClient, session: string, expectedRevision: number, text: string) =>
  SessionAppended.parse(
    (
      await send(who, session, {
        clientMessageId: randomUUID(),
        expectedRevision,
        body: text,
      }).expect(201)
    ).body,
  );
const history = async (who: ApiClient, session: string, q: Record<string, string> = {}) =>
  SessionMessagePage.parse(
    (
      await who
        .get(`/v1/cowork-sessions/${session}/messages?${new URLSearchParams(q)}`, h)
        .expect(200)
    ).body,
  );
const recents = async (who: ApiClient, q: Record<string, string> = {}) =>
  SessionRecent.parse(
    (
      await who
        .get(`/v1/companies/${p.company}/cowork-sessions?${new URLSearchParams(q)}`, h)
        .expect(200)
    ).body,
  );
const detail = async (who: ApiClient, session: string) =>
  CoworkSessionDetail.parse((await who.get(`/v1/cowork-sessions/${session}`, h).expect(200)).body);
const purge = async () =>
  (await db.su.query<{ n: number }>(`SELECT public.cowork_session_purge($1) AS n`, [tenant]))
    .rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cowork-sessions');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.commerceTask = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Rank export markets' }, h)
        .expect(201)
    ).body,
  ).id;
  ids.analyticsTask = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Rank export markets' }, h)
        .expect(201)
    ).body,
  ).id;
  ids.objective = (
    await alice
      .post(`/v1/companies/${p.company}/objectives`, { title: 'Grow exports' }, h)
      .expect(201)
  ).body.id;
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork session records', () => {
  it('keeps two similarly titled sessions of different projects and authors apart', async () => {
    const a = await create(alice, p.commerceProject, 'Export plan');
    const b = await create(alice, p.analyticsProject, 'Export plan');
    const d = await create(dave, p.commerceProject, 'Export plan');
    ids.a = a.id;
    ids.b = b.id;
    ids.d = d.id;
    await appendOk(alice, a.id, 0, 'Commerce: start with the ranked markets');
    await appendOk(alice, b.id, 0, 'Analytics: pull the tariff data');
    await appendOk(dave, d.id, 0, 'Dave: my own notes');
    // Switching restores only that session's history.
    expect((await history(alice, a.id)).items.map((m) => m.body)).toEqual([
      'Commerce: start with the ranked markets',
    ]);
    expect((await history(alice, b.id)).items.map((m) => m.body)).toEqual([
      'Analytics: pull the tariff data',
    ]);
    // Recents are personal: Alice sees her two (most recent first), Dave his one.
    expect((await recents(alice)).items.map((s) => s.id)).toEqual([b.id, a.id]);
    expect((await recents(dave)).items.map((s) => s.id)).toEqual([d.id]);
    // The project list is scoped to the project.
    const commerce = SessionRecent.parse(
      (await alice.get(`/v1/projects/${p.commerceProject}/cowork-sessions`, h).expect(200)).body,
    );
    expect(commerce.items.map((s) => s.id)).toEqual([a.id]);
    expect(commerce.items[0]!.lastMessage?.snippet).toBe('Commerce: start with the ranked markets');
    // Another person's session is not found, not forbidden.
    await dave.get(`/v1/cowork-sessions/${a.id}`, h).expect(404);
    await dave.get(`/v1/cowork-sessions/${a.id}/messages`, h).expect(404);
    await send(dave, a.id, {
      clientMessageId: randomUUID(),
      expectedRevision: 1,
      body: 'x',
    }).expect(404);
  });

  it('returns the same session for a repeated client session ID and refuses it with another title', async () => {
    const client = randomUUID();
    const first = CoworkSessionCreated.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/cowork-sessions`,
            { title: 'Retry', clientSessionId: client },
            h,
          )
          .expect(201)
      ).body,
    );
    const again = CoworkSessionCreated.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/cowork-sessions`,
            { title: 'Retry', clientSessionId: client },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(again).toMatchObject({ replayed: true, session: { id: first.session.id } });
    const r = await alice
      .post(
        `/v1/projects/${p.commerceProject}/cowork-sessions`,
        { title: 'Other', clientSessionId: client },
        h,
      )
      .expect(422);
    expect(r.body.code).toBe('idempotency_key_reuse');
  });

  it('paginates a long history in stable order with an older cursor and catches up with after', async () => {
    const s = await create(alice, p.commerceProject, 'Long history');
    for (let i = 1; i <= 7; i++) await appendOk(alice, s.id, i - 1, `m${i}`);
    const latest = await history(alice, s.id, { limit: '3' });
    expect(latest.items.map((m) => m.sequence)).toEqual([5, 6, 7]);
    expect(latest.revision).toBe(7);
    expect(latest.hasNewer).toBe(false);
    const older = await history(alice, s.id, { limit: '3', cursor: latest.olderCursor! });
    expect(older.items.map((m) => m.sequence)).toEqual([2, 3, 4]);
    expect(older.hasNewer).toBe(true);
    const first = await history(alice, s.id, { limit: '3', cursor: older.olderCursor! });
    expect(first.items.map((m) => m.sequence)).toEqual([1]);
    expect(first.olderCursor).toBeNull();
    const after = await history(alice, s.id, { after: '4', limit: '2' });
    expect(after.items.map((m) => m.body)).toEqual(['m5', 'm6']);
    expect(after.hasNewer).toBe(true);
    // A cursor of a sibling session is refused.
    const other = await create(alice, p.commerceProject, 'Sibling');
    const r = await alice
      .get(
        `/v1/cowork-sessions/${other.id}/messages?cursor=${encodeURIComponent(latest.olderCursor!)}`,
        h,
      )
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('allocates one sequence per concurrent append and refuses the stale one', async () => {
    const s = await create(alice, p.commerceProject, 'Concurrent');
    const results = await Promise.all(
      ['one', 'two', 'three'].map((body) =>
        send(alice, s.id, { clientMessageId: randomUUID(), expectedRevision: 0, body }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, 412, 412]);
    const stale = results.find((r) => r.status === 412)!;
    expect(stale.body.code).toBe('precondition_failed');
    expect(stale.headers.etag).toBe('"1"');
    expect((await history(alice, s.id)).items.map((m) => m.sequence)).toEqual([1]);
  });

  it('returns the original on a lost acknowledgement and refuses a reused ID with changed content', async () => {
    const s = await create(alice, p.commerceProject, 'Retry append');
    const client = randomUUID();
    const body = {
      clientMessageId: client,
      expectedRevision: 0,
      body: 'Only once',
      references: [{ kind: 'task', id: ids.commerceTask }],
    };
    const first = SessionAppended.parse((await send(alice, s.id, body).expect(201)).body);
    await appendOk(alice, s.id, 1, 'A later message');
    // The retry carries the old expected revision: still the original, not a 412 or a duplicate.
    const replay = SessionAppended.parse((await send(alice, s.id, body).expect(200)).body);
    expect(replay.replayed).toBe(true);
    expect(replay.message).toEqual(first.message);
    for (const changed of [
      { ...body, body: 'Only once!' },
      { ...body, references: [] },
    ]) {
      const r = await send(alice, s.id, changed).expect(422);
      expect(r.body.code).toBe('idempotency_key_reuse');
    }
    expect((await history(alice, s.id)).items.map((m) => m.body)).toEqual([
      'Only once',
      'A later message',
    ]);
  });

  it('resolves references in scope and refuses records of another project or company', async () => {
    const s = await create(alice, p.commerceProject, 'References');
    const sent = await send(alice, s.id, {
      clientMessageId: randomUUID(),
      expectedRevision: 0,
      body: 'Use these',
      references: [
        { kind: 'task', id: ids.commerceTask },
        { kind: 'objective', id: ids.objective },
      ],
    }).expect(201);
    const m = SessionAppended.parse(sent.body).message;
    expect(m.references).toEqual([
      {
        kind: 'task',
        id: ids.commerceTask,
        status: 'retained',
        title: 'Rank export markets',
        state: 'proposed',
      },
      {
        kind: 'objective',
        id: ids.objective,
        status: 'retained',
        title: 'Grow exports',
        state: 'proposed',
      },
    ]);
    for (const ref of [
      { kind: 'task', id: ids.analyticsTask }, // same company, another project
      { kind: 'run', id: ids.commerceTask }, // a task id offered as a run
      { kind: 'planDraft', id: randomUUID() },
    ]) {
      const r = await send(alice, s.id, {
        clientMessageId: randomUUID(),
        expectedRevision: 1,
        body: 'Nope',
        references: [ref],
      }).expect(400);
      expect(r.body.errors[0].path).toBe('references.0.id');
    }
    expect((await history(alice, s.id)).revision).toBe(1);
  });

  it('recovers a stale draft into exactly one append after the person reviews what changed', async () => {
    const s = await create(alice, p.commerceProject, 'Draft recovery');
    await appendOk(alice, s.id, 0, 'first');
    const client = randomUUID();
    const draft = SessionDraft.parse(
      (
        await alice
          .put(
            `/v1/cowork-sessions/${s.id}/draft`,
            {
              body: 'my long thought',
              clientMessageId: client,
              baseRevision: 1,
              references: [{ kind: 'task', id: ids.commerceTask }],
            },
            { ...h, 'If-Match': '"0"' },
          )
          .expect(200)
      ).body,
    );
    expect(draft.revision).toBe(1);
    expect(draft.references[0]).toMatchObject({ status: 'retained', title: 'Rank export markets' });
    // A second tab with the old draft revision is refused.
    await alice
      .put(
        `/v1/cowork-sessions/${s.id}/draft`,
        { body: 'x', clientMessageId: client, baseRevision: 1 },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(412);
    // Meanwhile the session moves on (another tab).
    await appendOk(alice, s.id, 1, 'intervening');
    // Reopening restores the draft; the stale send is refused and the text survives.
    const opened = await detail(alice, s.id);
    expect(opened.draft?.body).toBe('my long thought');
    expect(opened.attachments.folders.available).toBe(false);
    const payload = {
      clientMessageId: client,
      expectedRevision: opened.draft!.baseRevision,
      body: opened.draft!.body,
      references: [{ kind: 'task', id: ids.commerceTask }],
    };
    await send(alice, s.id, payload).expect(412);
    expect((await detail(alice, s.id)).draft?.body).toBe('my long thought');
    const page = await history(alice, s.id, { after: String(opened.draft!.baseRevision) });
    const seen = interveningAfter(opened.draft!.baseRevision, page);
    expect(seen.unseen.map((m) => m.body)).toEqual(['intervening']);
    const sent = SessionAppended.parse(
      (
        await send(alice, s.id, { ...payload, expectedRevision: seen.nextExpectedRevision }).expect(
          201,
        )
      ).body,
    );
    expect(sent.message.sequence).toBe(3);
    // The ack was lost: sending again is the same message, and the draft is gone.
    await send(alice, s.id, { ...payload, expectedRevision: seen.nextExpectedRevision }).expect(
      200,
    );
    expect((await detail(alice, s.id)).draft).toBeNull();
    expect((await history(alice, s.id)).items.map((m) => m.body)).toEqual([
      'first',
      'intervening',
      'my long thought',
    ]);
  });

  it('hides a deletion at once, purges unless held, and reapplies markers to a restored copy', async () => {
    const del = await create(alice, p.commerceProject, 'To delete');
    await appendOk(alice, del.id, 0, 'secret text');
    const held = await create(alice, p.commerceProject, 'Held');
    await appendOk(alice, held.id, 0, 'held text');
    const old = await create(alice, p.commerceProject, 'Stale for a month');
    await appendOk(alice, old.id, 0, 'old text');
    await db.su.query(
      `UPDATE cowork_sessions SET last_used_at = now() - interval '31 days' WHERE id = $1`,
      [old.id],
    );
    await db.su.query(
      `INSERT INTO cowork_session_holds (tenant_id, session_id, reason) VALUES ($1, $2, 'litigation hold')`,
      [tenant, held.id],
    );
    const snapshot = (await db.su.query(`SELECT * FROM cowork_sessions WHERE id = $1`, [del.id]))
      .rows[0];
    await alice.delete(`/v1/cowork-sessions/${del.id}`, h).expect(204);
    await alice.delete(`/v1/cowork-sessions/${held.id}`, h).expect(204);
    for (const id of [del.id, held.id]) {
      await alice.get(`/v1/cowork-sessions/${id}`, h).expect(404);
      await alice.get(`/v1/cowork-sessions/${id}/messages`, h).expect(404);
      expect((await recents(alice, { limit: '50' })).items.map((s) => s.id)).not.toContain(id);
    }
    expect(await purge()).toBe(2); // the deleted one and the one unused for 30 days
    const left = await db.su.query<{ id: string }>(
      `SELECT id FROM cowork_sessions WHERE id = ANY($1)`,
      [[del.id, held.id, old.id]],
    );
    expect(left.rows.map((r) => r.id)).toEqual([held.id]); // the hold keeps it (still hidden)
    const bodies = await db.su.query(
      `SELECT 1 FROM cowork_session_messages WHERE body = 'secret text'`,
    );
    expect(bodies.rowCount).toBe(0);
    // Content-free markers remain for both purged sessions.
    const markers = await db.su.query<{ session_id: string; purged: boolean }>(
      `SELECT session_id, purged_at IS NOT NULL AS purged FROM cowork_session_deletions WHERE session_id = ANY($1) ORDER BY session_id`,
      [[del.id, old.id]],
    );
    expect(markers.rows.every((r) => r.purged)).toBe(true);
    expect(markers.rowCount).toBe(2);
    // A restore brings the row back: it is not served, and the next purge removes it again.
    await db.su.query(
      `INSERT INTO cowork_sessions (id, tenant_id, company_id, project_id, owner_id, client_session_id, title, revision, created_at, last_used_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
      [
        snapshot.id,
        snapshot.tenant_id,
        snapshot.company_id,
        snapshot.project_id,
        snapshot.owner_id,
        snapshot.client_session_id,
        snapshot.title,
        snapshot.revision,
        snapshot.created_at,
      ],
    );
    await alice.get(`/v1/cowork-sessions/${del.id}`, h).expect(404);
    expect(await purge()).toBe(1);
    // Releasing the hold lets the next purge remove the deleted, held session.
    await db.su.query(`DELETE FROM cowork_session_holds WHERE session_id = $1`, [held.id]);
    expect(await purge()).toBe(1);
  });
});
