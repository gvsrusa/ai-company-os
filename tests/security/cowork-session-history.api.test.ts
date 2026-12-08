import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  InvitationCreated,
  SessionHistory,
  SessionLifecyclePreview,
  SessionSearchPage,
  SessionSharing,
  confirmReviewed,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 14b security negatives (ADR-0228 addendum). Shared history needs an explicit participant
 * grant; management needs the owner or a manager; visibility applies before hits, snippets,
 * totals and pages. Real tokens, real RLS.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let erin: ApiClient; // bob@beta.test, also a member here (in no session)
let bob: ApiClient; // the same person, in his own tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const setState = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    tenant,
    state,
  ]);
const create = async (who: ApiClient, project: string, title: string, headers = h) =>
  CoworkSessionCreated.parse(
    (
      await who
        .post(
          `/v1/projects/${project}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          headers,
        )
        .expect(201)
    ).body,
  ).session.id;
const append = (who: ApiClient, session: string, expectedRevision: number, body: string) =>
  who.post(
    `/v1/cowork-sessions/${session}/messages`,
    { clientMessageId: randomUUID(), expectedRevision, body },
    h,
  );
const revision = async (who: ApiClient, session: string) =>
  SessionSharing.parse(
    (await who.get(`/v1/cowork-sessions/${session}/sharing`, h).expect(200)).body,
  ).metadataRevision;
const share = async (session: string, user: string, canManage: boolean) =>
  alice
    .put(
      `/v1/cowork-sessions/${session}/participants/${user}`,
      { canManage },
      { ...h, 'If-Match': `"${await revision(alice, session)}"` },
    )
    .expect(200);
const search = async (who: ApiClient, q: string, headers = h) =>
  SessionSearchPage.parse(
    (
      await who
        .get(`/v1/companies/${p.company}/cowork-session-search?q=${encodeURIComponent(q)}`, headers)
        .expect(200)
    ).body,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  erin = bob;
  tenant = await createTenant(alice, 'cowork-history-sec');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
    [erin, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  ids.erin = await me(erin);
  ids.private = await create(alice, p.commerceProject, 'Private quartz');
  await append(alice, ids.private, 0, 'quartzword private body').expect(201);
  ids.shared = await create(alice, p.commerceProject, 'Shared quartz');
  await append(alice, ids.shared, 0, 'quartzword shared body').expect(201);
  ids.sharedMessage = (
    await alice.get(`/v1/cowork-sessions/${ids.shared}/messages`, h).expect(200)
  ).body.items[0].id;
  await share(ids.shared, ids.carol, false);
  await share(ids.shared, ids.dave, false);
  ids.otherCompany = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'otherco', name: 'Other Co' }, h)
      .expect(201)
  ).body.id;
  ids.bobTenant = await createTenant(bob, 'cowork-history-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork session history isolation', () => {
  it('discloses nothing to another tenant, an anonymous caller or a non-participant', async () => {
    const paths = [
      `/v1/companies/${p.company}/cowork-session-search?q=quartzword`,
      `/v1/companies/${p.company}/cowork-session-history`,
      `/v1/cowork-sessions/${ids.shared}/sharing`,
      `/v1/cowork-sessions/${ids.shared}/message-window?messageId=${ids.sharedMessage}`,
    ];
    for (const path of paths) {
      await bob.get(path, bh).expect(404);
      await api.anon.get(path, h).expect(401);
    }
    // Erin is a member of the same company but in no session: zero titles, hits and counts.
    expect(await search(erin, 'quartzword')).toMatchObject({ total: 0, items: [] });
    const erinHistory = SessionHistory.parse(
      (await erin.get(`/v1/companies/${p.company}/cowork-session-history`, h).expect(200)).body,
    );
    expect(erinHistory.items).toEqual([]);
    await erin.get(`/v1/cowork-sessions/${ids.shared}/sharing`, h).expect(404);
    await erin
      .get(`/v1/cowork-sessions/${ids.shared}/message-window?messageId=${ids.sharedMessage}`, h)
      .expect(404);
    // Naming someone else's session in a preview, a group or pins is refused, never echoed.
    for (const r of [
      await erin
        .post(
          `/v1/companies/${p.company}/cowork-session-lifecycle/preview`,
          { action: 'archive', sessionIds: [ids.shared] },
          h,
        )
        .expect(400),
      await erin
        .post(
          `/v1/companies/${p.company}/cowork-session-groups`,
          { name: 'grab', clientGroupId: randomUUID(), sessionIds: [ids.private] },
          h,
        )
        .expect(400),
      await erin
        .put(
          `/v1/companies/${p.company}/cowork-session-pins`,
          { expected: [], pinned: [ids.private] },
          h,
        )
        .expect(400),
    ])
      expect(JSON.stringify(r.body)).not.toContain('quartz');
    // A participant sees only the shared session: the private one stays private.
    const daves = await search(dave, 'quartzword');
    expect(daves.items.map((x) => x.sessionId)).toEqual([ids.shared]);
    expect(daves.total).toBe(1);
  });

  it('refuses mismatched company scopes', async () => {
    await alice
      .get(
        `/v1/companies/${ids.otherCompany}/cowork-session-search?q=quartzword&sessionId=${ids.shared}`,
        h,
      )
      .expect(404);
    await alice
      .get(
        `/v1/companies/${p.company}/cowork-session-search?q=quartzword&projectId=${randomUUID()}`,
        h,
      )
      .expect(404);
    expect(
      (
        await alice
          .post(
            `/v1/companies/${ids.otherCompany}/cowork-session-lifecycle`,
            {
              action: 'archive',
              clientRequestId: randomUUID(),
              sessions: [{ id: ids.shared, metadataRevision: 2 }],
            },
            h,
          )
          .expect(412)
      ).body.code,
    ).toBe('precondition_failed');
  });

  it('lets a participant and an auditor read but not manage, and refuses auditor mutation', async () => {
    const rev = await revision(alice, ids.shared);
    // A plain participant cannot rename, add people or archive.
    await dave
      .patch(
        `/v1/cowork-sessions/${ids.shared}/sharing`,
        { title: 'Mine' },
        {
          ...h,
          'If-Match': `"${rev}"`,
        },
      )
      .expect(403);
    await dave
      .put(
        `/v1/cowork-sessions/${ids.shared}/participants/${ids.erin}`,
        { canManage: true },
        {
          ...h,
          'If-Match': `"${rev}"`,
        },
      )
      .expect(403);
    const review = SessionLifecyclePreview.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/cowork-session-lifecycle/preview`,
            { action: 'archive', sessionIds: [ids.shared] },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(review.sessions[0]).toMatchObject({ role: 'participant', eligible: false });
    expect(review.canApply).toBe(false);
    await dave
      .post(
        `/v1/companies/${p.company}/cowork-session-lifecycle`,
        confirmReviewed(review, randomUUID()),
        h,
      )
      .expect(403);
    await dave
      .delete(`/v1/cowork-sessions/${ids.shared}`, h)
      .expect((r) => expect([403, 404]).toContain(r.status));
    // The auditor participant reads and searches, but every shared mutation is refused by role.
    expect((await search(carol, 'quartzword')).total).toBe(1);
    await carol
      .patch(
        `/v1/cowork-sessions/${ids.shared}/sharing`,
        { title: 'x' },
        {
          ...h,
          'If-Match': `"${rev}"`,
        },
      )
      .expect(403);
    await carol
      .post(
        `/v1/companies/${p.company}/cowork-session-lifecycle`,
        confirmReviewed(review, randomUUID()),
        h,
      )
      .expect(403);
    await append(carol, ids.shared, 1, 'auditor').expect(403);
    // Nothing changed.
    expect(await revision(alice, ids.shared)).toBe(rev);
  });

  it('hides everything from a suspended participant', async () => {
    await setState(ids.dave, 'suspended');
    try {
      await dave
        .get(`/v1/companies/${p.company}/cowork-session-search?q=quartzword`, h)
        .expect(404);
      await dave.get(`/v1/cowork-sessions/${ids.shared}/sharing`, h).expect(404);
      await asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: tenant }, async (c) => {
        expect((await c.query(`SELECT id FROM cowork_sessions`)).rows).toEqual([]);
        expect((await c.query(`SELECT 1 FROM cowork_session_participants`)).rows).toEqual([]);
      });
    } finally {
      await setState(ids.dave, 'active');
    }
    expect((await search(dave, 'quartzword')).total).toBe(1);
  });

  it('refuses a manager whose grant is revoked between review and effect', async () => {
    const sid = await create(alice, p.analyticsProject, 'Revocable');
    await share(sid, ids.erin, true);
    const review = SessionLifecyclePreview.parse(
      (
        await erin
          .post(
            `/v1/companies/${p.company}/cowork-session-lifecycle/preview`,
            { action: 'archive', sessionIds: [sid] },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(review.canApply).toBe(true);
    await alice
      .delete(`/v1/cowork-sessions/${sid}/participants/${ids.erin}`, {
        ...h,
        'If-Match': `"${await revision(alice, sid)}"`,
      })
      .expect(204);
    await erin
      .post(
        `/v1/companies/${p.company}/cowork-session-lifecycle`,
        confirmReviewed(review, randomUUID()),
        h,
      )
      .expect(412);
    await erin.get(`/v1/cowork-sessions/${sid}`, h).expect(404);
  });

  it('binds search cursors to the caller and the query', async () => {
    for (let i = 1; i <= 3; i++)
      await append(alice, ids.shared, i, `quartzword more ${i}`).expect(201);
    const first = SessionSearchPage.parse(
      (
        await alice
          .get(`/v1/companies/${p.company}/cowork-session-search?q=quartzword&limit=1`, h)
          .expect(200)
      ).body,
    );
    const cursor = encodeURIComponent(first.nextCursor!);
    for (const [who, q] of [
      [dave, 'quartzword'],
      [alice, 'quartzword%20shared'],
    ] as const) {
      const r = await who
        .get(`/v1/companies/${p.company}/cowork-session-search?q=${q}&cursor=${cursor}`, h)
        .expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
  });

  it('enforces explicit grants and owner/manager changes at the database', async () => {
    const attempt = (user: string, sql: string, params: unknown[] = []) =>
      asRuntime(db.runtimeUrl, { userId: user, tenantId: tenant }, async (c) => {
        try {
          const r = await c.query(sql, params);
          return `rows:${r.rowCount}`;
        } catch (e) {
          return (e as Error).message;
        }
      });
    // A member cannot grant themselves a session.
    expect(
      await attempt(
        ids.erin,
        `INSERT INTO cowork_session_participants (tenant_id, session_id, user_id, added_by) VALUES ($1, $2, $3, $3)`,
        [tenant, ids.private, ids.erin],
      ),
    ).toMatch(/row-level security/);
    // A participant without management cannot rename or archive.
    expect(
      await attempt(
        ids.dave,
        `UPDATE cowork_sessions SET title = 'x', metadata_revision = metadata_revision + 1 WHERE id = $1`,
        [ids.shared],
      ),
    ).toMatch(/owner or a manager/);
    // Nobody sees another person's preferences or groups.
    await alice
      .put(`/v1/cowork-sessions/${ids.shared}/read-position`, { readSequence: 1 }, h)
      .expect(200);
    expect(
      await attempt(ids.dave, `SELECT 1 FROM cowork_session_preferences WHERE user_id = $1`, [
        ids.alice,
      ]),
    ).toBe('rows:0');
    // A participant cannot delete the session (owner or manager only).
    expect(
      await attempt(
        ids.dave,
        `INSERT INTO cowork_session_deletions (tenant_id, session_id, deleted_by) VALUES ($1, $2, $3)`,
        [tenant, ids.shared, ids.dave],
      ),
    ).toMatch(/owner of a visible session/);
    expect(await attempt(ids.dave, `SELECT 1 FROM cowork_session_lifecycle_requests`)).toBe(
      'rows:0',
    );
  });
});
