import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  CoworkSessionDetail,
  InvitationCreated,
  SessionAppended,
  SessionGroupCreated,
  SessionHistory,
  SessionLifecyclePreview,
  SessionLifecycleResult,
  SessionMessagePage,
  SessionMessageWindow,
  SessionSearchPage,
  SessionSharing,
  Task,
  confirmReviewed,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 14b (ADR-0228 addendum): search message bodies and organize visible history. Real
 * tokens, real RLS, everything through the public API. The superuser only ages rows, places a
 * hold, runs the owner purge and re-inserts purged rows to stand in for a backup restore.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const create = async (who: ApiClient, project: string, title: string) =>
  CoworkSessionCreated.parse(
    (
      await who
        .post(
          `/v1/projects/${project}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          h,
        )
        .expect(201)
    ).body,
  ).session;
const append = async (who: ApiClient, session: string, expectedRevision: number, body: string) =>
  SessionAppended.parse(
    (
      await who
        .post(
          `/v1/cowork-sessions/${session}/messages`,
          { clientMessageId: randomUUID(), expectedRevision, body },
          h,
        )
        .expect(201)
    ).body,
  ).message;
const search = async (who: ApiClient, q: Record<string, string>) =>
  SessionSearchPage.parse(
    (
      await who
        .get(`/v1/companies/${p.company}/cowork-session-search?${new URLSearchParams(q)}`, h)
        .expect(200)
    ).body,
  );
const history = async (who: ApiClient, q: Record<string, string> = {}) =>
  SessionHistory.parse(
    (
      await who
        .get(`/v1/companies/${p.company}/cowork-session-history?${new URLSearchParams(q)}`, h)
        .expect(200)
    ).body,
  );
const sharing = async (who: ApiClient, session: string) =>
  SessionSharing.parse(
    (await who.get(`/v1/cowork-sessions/${session}/sharing`, h).expect(200)).body,
  );
const preview = async (who: ApiClient, body: Record<string, unknown>) =>
  SessionLifecyclePreview.parse(
    (
      await who
        .post(`/v1/companies/${p.company}/cowork-session-lifecycle/preview`, body, h)
        .expect(200)
    ).body,
  );
const lifecycle = (who: ApiClient, body: unknown) =>
  who.post(`/v1/companies/${p.company}/cowork-session-lifecycle`, body, h);
const addParticipant = async (session: string, user: string, canManage = false) => {
  const s = await sharing(alice, session);
  return SessionSharing.parse(
    (
      await alice
        .put(
          `/v1/cowork-sessions/${session}/participants/${user}`,
          { canManage },
          { ...h, 'If-Match': `"${s.metadataRevision}"` },
        )
        .expect(200)
    ).body,
  );
};
const purge = async () =>
  (await db.su.query<{ n: number }>(`SELECT public.cowork_session_purge($1) AS n`, [tenant]))
    .rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cowork-history');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Rank export markets' }, h)
        .expect(201)
    ).body,
  ).id;
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork session history', () => {
  it('finds equal text in different messages and projects, and opens an old hit exactly', async () => {
    const a = await create(alice, p.commerceProject, 'Commerce export');
    const b = await create(alice, p.analyticsProject, 'Analytics export');
    ids.a = a.id;
    ids.b = b.id;
    let rev = 0;
    const early = await append(alice, a.id, rev++, 'The tariff schedule for 50%_off kites');
    for (let i = 0; i < 60; i++) await append(alice, a.id, rev++, `filler ${i}`);
    await append(alice, a.id, rev, 'Tariff schedule again, newest');
    const other = await append(alice, b.id, 0, 'tariff SCHEDULE in analytics');
    const all = await search(alice, { q: 'tariff schedule' });
    expect(all.total).toBe(3);
    expect(all.items.map((x) => x.messageId)).toEqual([other.id, expect.any(String), early.id]);
    expect(new Set(all.items.map((x) => x.project.id))).toEqual(
      new Set([p.commerceProject, p.analyticsProject]),
    );
    // A literal search: % and _ are characters, not wildcards.
    expect((await search(alice, { q: '50%_off' })).items.map((x) => x.messageId)).toEqual([
      early.id,
    ]);
    expect((await search(alice, { q: '50%xoff' })).total).toBe(0);
    // Scoped to one session or one project.
    expect((await search(alice, { q: 'tariff', sessionId: b.id })).total).toBe(1);
    expect((await search(alice, { q: 'tariff', projectId: p.commerceProject })).total).toBe(2);
    const hit = all.items.find((x) => x.messageId === early.id)!;
    expect(hit).toMatchObject({ sessionId: a.id, sequence: 1, sessionTitle: 'Commerce export' });
    expect(hit.snippet.text).toContain('tariff schedule');
    // The hit is outside the newest page of 50: the window opens on it.
    const latest = SessionMessagePage.parse(
      (await alice.get(`/v1/cowork-sessions/${a.id}/messages?limit=50`, h).expect(200)).body,
    );
    expect(latest.items.some((m) => m.id === early.id)).toBe(false);
    const win = SessionMessageWindow.parse(
      (
        await alice
          .get(`/v1/cowork-sessions/${a.id}/message-window?messageId=${early.id}&radius=2`, h)
          .expect(200)
      ).body,
    );
    expect(win.focus).toEqual({ messageId: early.id, sequence: 1 });
    expect(win.items.map((m) => m.sequence)).toEqual([1, 2, 3]);
    expect(win.olderCursor).toBeNull();
    expect(win.hasNewer).toBe(true);
    const mid = SessionMessageWindow.parse(
      (
        await alice
          .get(
            `/v1/cowork-sessions/${a.id}/message-window?messageId=${latest.items[0]!.id}&radius=1`,
            h,
          )
          .expect(200)
      ).body,
    );
    // Its older cursor continues with the ordinary history read.
    const before = SessionMessagePage.parse(
      (
        await alice
          .get(
            `/v1/cowork-sessions/${a.id}/messages?limit=2&cursor=${encodeURIComponent(mid.olderCursor!)}`,
            h,
          )
          .expect(200)
      ).body,
    );
    expect(before.items.at(-1)!.sequence).toBe(mid.items[0]!.sequence - 1);
    // A message of another session is not found through this one.
    await alice
      .get(`/v1/cowork-sessions/${a.id}/message-window?messageId=${other.id}`, h)
      .expect(404);
  });

  it('pages a fixed window while new matching messages arrive', async () => {
    const s = await create(alice, p.commerceProject, 'Needles');
    for (let i = 0; i < 5; i++) await append(alice, s.id, i, `needle ${i}`);
    const first = await search(alice, { q: 'needle', limit: '2' });
    expect(first.total).toBe(5);
    await append(alice, s.id, 5, 'needle late');
    const second = await search(alice, { q: 'needle', limit: '2', cursor: first.nextCursor! });
    const third = await search(alice, { q: 'needle', limit: '2', cursor: second.nextCursor! });
    expect(second.total).toBe(5);
    const bodies = [...first.items, ...second.items, ...third.items].map((x) => x.sequence);
    expect(bodies).toEqual([5, 4, 3, 2, 1]);
    expect(third.nextCursor).toBeNull();
    // A cursor of another query does not open.
    const r = await alice
      .get(
        `/v1/companies/${p.company}/cowork-session-search?q=haystack&cursor=${encodeURIComponent(first.nextCursor!)}`,
        h,
      )
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
    // A new search sees the late message.
    expect((await search(alice, { q: 'needle' })).total).toBe(6);
  });

  it('shares explicitly, keeps pins, read positions and drafts personal, and revokes at once', async () => {
    const s = await create(alice, p.commerceProject, 'Shared plan');
    ids.shared = s.id;
    await append(alice, s.id, 0, 'shared kickoff note');
    // Membership alone exposes nothing.
    expect((await history(dave)).items.map((x) => x.session.id)).not.toContain(s.id);
    expect((await search(dave, { q: 'kickoff' })).total).toBe(0);
    await dave.get(`/v1/cowork-sessions/${s.id}`, h).expect(404);
    const shared = await addParticipant(s.id, ids.dave);
    expect(shared.participants.map((x) => x.userId)).toEqual([ids.dave]);
    expect(shared.metadataRevision).toBe(1);
    // Dave now reads, searches and appends (legacy append path, same sequence rules).
    const daveView = (await history(dave)).items.find((x) => x.session.id === s.id)!;
    expect(daveView.shared.role).toBe('participant');
    expect(daveView.personal.unread).toBe(1);
    expect((await search(dave, { q: 'kickoff' })).total).toBe(1);
    await append(dave, s.id, 1, 'dave replies');
    // Read positions are each person's own.
    await alice
      .put(`/v1/cowork-sessions/${s.id}/read-position`, { readSequence: 2 }, h)
      .expect(200);
    await dave.put(`/v1/cowork-sessions/${s.id}/read-position`, { readSequence: 0 }, h).expect(200);
    await dave.put(`/v1/cowork-sessions/${s.id}/read-position`, { readSequence: 3 }, h).expect(400);
    const aliceItem = (await history(alice)).items.find((x) => x.session.id === s.id)!;
    expect(aliceItem.personal).toMatchObject({ readSequence: 2, unread: 0 });
    expect((await history(dave)).items.find((x) => x.session.id === s.id)!.personal.unread).toBe(2);
    // Pins too: Alice pins it, Dave does not see it pinned.
    await alice
      .put(`/v1/companies/${p.company}/cowork-session-pins`, { expected: [], pinned: [s.id] }, h)
      .expect(200);
    expect((await history(alice)).pinned.map((x) => x.session.id)).toEqual([s.id]);
    expect((await history(dave)).pinned).toEqual([]);
    // A stale pin order is refused.
    await alice
      .put(`/v1/companies/${p.company}/cowork-session-pins`, { expected: [], pinned: [] }, h)
      .expect(412);
    // Dave's draft stays his own.
    await dave
      .put(
        `/v1/cowork-sessions/${s.id}/draft`,
        { body: 'dave private draft', clientMessageId: randomUUID(), baseRevision: 2 },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(200);
    const aliceDetail = CoworkSessionDetail.parse(
      (await alice.get(`/v1/cowork-sessions/${s.id}`, h).expect(200)).body,
    );
    expect(aliceDetail.draft).toBeNull();
    // Removal takes everything away at once.
    const now = await sharing(alice, s.id);
    await alice
      .delete(`/v1/cowork-sessions/${s.id}/participants/${ids.dave}`, {
        ...h,
        'If-Match': `"${now.metadataRevision}"`,
      })
      .expect(204);
    await dave.get(`/v1/cowork-sessions/${s.id}`, h).expect(404);
    await dave.get(`/v1/cowork-sessions/${s.id}/messages`, h).expect(404);
    const after = await search(dave, { q: 'kickoff' });
    expect(after).toMatchObject({ total: 0, items: [] });
    expect((await history(dave)).items.map((x) => x.session.id)).not.toContain(s.id);
  });

  it('archives and restores the reviewed set of a group, refusing stale or changed reviews', async () => {
    const one = await create(alice, p.commerceProject, 'Group one');
    const two = await create(alice, p.analyticsProject, 'Group two');
    const created = SessionGroupCreated.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/cowork-session-groups`,
            { name: 'Q3 launch', clientGroupId: randomUUID(), sessionIds: [one.id, two.id] },
            h,
          )
          .expect(201)
      ).body,
    );
    const group = created.group;
    expect(group.sessionIds).toEqual([one.id, two.id]);
    const review = await preview(alice, { action: 'archive', groupId: group.id });
    expect(review.sessions.map((s) => [s.id, s.role, s.eligible])).toEqual([
      [one.id, 'owner', true],
      [two.id, 'owner', true],
    ]);
    expect(review.canApply).toBe(true);
    // The group changes after the review: the confirmation is refused, nothing changes.
    const three = await create(alice, p.commerceProject, 'Group three');
    await alice
      .patch(
        `/v1/cowork-session-groups/${group.id}`,
        { sessionIds: [one.id, two.id, three.id] },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    await lifecycle(alice, confirmReviewed(review, randomUUID())).expect(412);
    // Review again and confirm: exactly the three are archived.
    const again = await preview(alice, { action: 'archive', groupId: group.id });
    const key = randomUUID();
    const done = SessionLifecycleResult.parse(
      (await lifecycle(alice, confirmReviewed(again, key)).expect(200)).body,
    );
    expect(done.sessions.map((s) => s.metadataRevision)).toEqual([1, 1, 1]);
    // A lost reply: the same request returns the original; a changed one is refused.
    const replay = SessionLifecycleResult.parse(
      (await lifecycle(alice, confirmReviewed(again, key)).expect(200)).body,
    );
    expect(replay).toMatchObject({ replayed: true, appliedAt: done.appliedAt });
    const changed = await lifecycle(alice, {
      ...confirmReviewed(again, key),
      action: 'delete',
    }).expect(422);
    expect(changed.body.code).toBe('idempotency_key_reuse');
    const archived = await history(alice, { view: 'archived' });
    expect(archived.items.map((x) => x.session.id).sort()).toEqual(
      [one.id, two.id, three.id].sort(),
    );
    expect((await history(alice)).items.map((x) => x.session.id)).not.toContain(one.id);
    // A restore reviewed before the archive is stale.
    await lifecycle(alice, {
      action: 'restore',
      clientRequestId: randomUUID(),
      sessions: [{ id: one.id, metadataRevision: 0 }],
    }).expect(412);
    const restore = await preview(alice, { action: 'restore', groupId: group.id });
    await lifecycle(alice, confirmReviewed(restore, randomUUID())).expect(200);
    expect((await history(alice, { view: 'archived' })).items).toEqual([]);
    // Rename is shared and versioned.
    const s = await sharing(alice, one.id);
    await alice
      .patch(
        `/v1/cowork-sessions/${one.id}/sharing`,
        { title: 'Renamed' },
        {
          ...h,
          'If-Match': `"${s.metadataRevision}"`,
        },
      )
      .expect(200);
    await alice
      .patch(
        `/v1/cowork-sessions/${one.id}/sharing`,
        { title: 'Again' },
        {
          ...h,
          'If-Match': `"${s.metadataRevision}"`,
        },
      )
      .expect(412);
  });

  it('races two confirmations of one review: one applies, the other is refused', async () => {
    const s = await create(alice, p.commerceProject, 'Race');
    const review = await preview(alice, { action: 'archive', sessionIds: [s.id] });
    const results = await Promise.all([
      lifecycle(alice, confirmReviewed(review, randomUUID())),
      lifecycle(alice, confirmReviewed(review, randomUUID())),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
  });

  it('hides a deleted set from hits, snippets and counts at once, keeps held and referenced records, and purges a restored copy', async () => {
    const gone = await create(alice, p.commerceProject, 'Delete me');
    const m = SessionAppended.parse(
      (
        await alice
          .post(
            `/v1/cowork-sessions/${gone.id}/messages`,
            {
              clientMessageId: randomUUID(),
              expectedRevision: 0,
              body: 'zebracode secret',
              references: [{ kind: 'task', id: ids.task }],
            },
            h,
          )
          .expect(201)
      ).body,
    ).message;
    const held = await create(alice, p.commerceProject, 'Held');
    await append(alice, held.id, 0, 'zebracode held');
    expect((await search(alice, { q: 'zebracode' })).total).toBe(2);
    await db.su.query(
      `INSERT INTO cowork_session_holds (tenant_id, session_id, reason) VALUES ($1, $2, 'legal hold')`,
      [tenant, held.id],
    );
    const snapshot = (await db.su.query(`SELECT * FROM cowork_sessions WHERE id = $1`, [gone.id]))
      .rows[0];
    const review = await preview(alice, { action: 'delete', sessionIds: [gone.id, held.id] });
    expect(review.consequence).toContain('cannot be undone');
    await lifecycle(alice, confirmReviewed(review, randomUUID())).expect(200);
    expect(await search(alice, { q: 'zebracode' })).toMatchObject({ total: 0, items: [] });
    await alice
      .get(`/v1/cowork-sessions/${gone.id}/message-window?messageId=${m.id}`, h)
      .expect(404);
    expect(await purge()).toBeGreaterThanOrEqual(1);
    const rows = await db.su.query<{ id: string }>(
      `SELECT id FROM cowork_sessions WHERE id = ANY($1)`,
      [[gone.id, held.id]],
    );
    expect(rows.rows.map((r) => r.id)).toEqual([held.id]); // held: kept, still hidden
    const trigram = await db.su.query(
      `SELECT 1 FROM cowork_session_messages WHERE lower(body) LIKE '%zebracode secret%'`,
    );
    expect(trigram.rowCount).toBe(0);
    // The referenced task is an independent record: the purge leaves it.
    await alice.get(`/v1/tasks/${ids.task}`, h).expect(200);
    // A backup copy predating the deletion is restored: still hidden, and purged again.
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
    await db.su.query(
      `INSERT INTO cowork_session_messages (id, tenant_id, session_id, sequence, author_id, client_message_id, body, content_digest)
       VALUES ($1,$2,$3,1,$4,gen_random_uuid(),'zebracode secret','sha256:' || repeat('a', 64))`,
      [m.id, tenant, gone.id, ids.alice],
    );
    expect((await search(alice, { q: 'zebracode' })).total).toBe(0);
    expect(await purge()).toBe(1);
    const restored = await db.su.query(`SELECT 1 FROM cowork_sessions WHERE id = $1`, [gone.id]);
    expect(restored.rowCount).toBe(0);
  });
});
