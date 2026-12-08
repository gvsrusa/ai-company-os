import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CoworkSessionCreated,
  InvitationCreated,
  SessionSharing,
  SkillChatDraft,
  SkillChatDraftList,
  SkillChatDraftPreview,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 06c security negatives (ADR-0223): selection is resolved from message IDs under the
 * reader's own access; drafts are private to their author; access is rechecked on extraction and
 * on submission for review. Real tokens, real RLS.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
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
const session = async (who: ApiClient, project: string, title: string, headers = h) =>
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
const say = async (who: ApiClient, s: string, rev: number, body: string, headers = h) =>
  (
    await who
      .post(
        `/v1/cowork-sessions/${s}/messages`,
        { clientMessageId: randomUUID(), expectedRevision: rev, body },
        headers,
      )
      .expect(201)
  ).body.message.id as string;
const sel = (...messages: string[]) => ({
  mode: 'new',
  key: 'secure-notes',
  messages: messages.map((messageId) => ({ messageId, redactions: [] })),
});
const previewOf = (who: ApiClient, s: string, body: object, headers = h) =>
  who.post(`/v1/cowork-sessions/${s}/skill-drafts/preview`, body, headers);
const createDraft = async (who: ApiClient, s: string, body: object) => {
  const pv = SkillChatDraftPreview.parse((await previewOf(who, s, body).expect(200)).body);
  return SkillChatDraft.parse(
    (
      await who
        .post(
          `/v1/cowork-sessions/${s}/skill-drafts`,
          { ...body, selectionDigest: pv.selectionDigest },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
};
const share = async (s: string, user: string) => {
  const rev = SessionSharing.parse(
    (await alice.get(`/v1/cowork-sessions/${s}/sharing`, h).expect(200)).body,
  ).metadataRevision;
  await alice
    .put(
      `/v1/cowork-sessions/${s}/participants/${user}`,
      { canManage: false },
      { ...h, 'If-Match': `"${rev}"` },
    )
    .expect(200);
};
const unshare = async (s: string, user: string) => {
  const rev = SessionSharing.parse(
    (await alice.get(`/v1/cowork-sessions/${s}/sharing`, h).expect(200)).body,
  ).metadataRevision;
  const r = await alice.delete(`/v1/cowork-sessions/${s}/participants/${user}`, {
    ...h,
    'If-Match': `"${rev}"`,
  });
  expect([200, 204]).toContain(r.status);
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-skill-chat-sec');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  ids.main = await session(alice, p.commerceProject, 'Main');
  ids.m1 = await say(alice, ids.main, 0, 'Keep incident notes short.');
  ids.m2 = await say(alice, ids.main, 1, 'Escalate after ten minutes.');
  ids.other = await session(alice, p.commerceProject, 'Other');
  ids.otherMsg = await say(alice, ids.other, 0, 'A message of another conversation.');
  ids.otherCompany = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'otherco', name: 'Other Co' }, h)
      .expect(201)
  ).body.id;
  const bobTenant = await createTenant(bob, 'cowork-skill-chat-sec-b');
  bh = { 'X-Tenant-Id': bobTenant };
  const bp = await seedPortfolio(bob, bobTenant);
  ids.bobSession = await session(bob, bp.commerceProject, 'Bob', bh);
  ids.bobMsg = await say(bob, ids.bobSession, 0, 'Bob private text', bh);
  ids.draft = (await createDraft(alice, ids.main, sel(ids.m1))).id;
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('selection is resolved under the reader’s own access', () => {
  it('refuses message IDs of another conversation or tenant without disclosing them', async () => {
    for (const foreign of [ids.otherMsg, ids.bobMsg, randomUUID()]) {
      const r = await previewOf(alice, ids.main, sel(ids.m1, foreign!)).expect(400);
      expect(r.body.code).toBe('validation_failed');
      expect(JSON.stringify(r.body)).not.toContain('Bob private text');
      expect(JSON.stringify(r.body)).not.toContain('another conversation');
    }
    // Another tenant's session is not found, and an anonymous caller is unauthenticated.
    await previewOf(alice, ids.bobSession!, sel(ids.bobMsg!)).expect(404);
    await previewOf(bob, ids.main!, sel(ids.m1!), bh).expect(404);
    await previewOf(api.anon, ids.main!, sel(ids.m1!)).expect(401);
  });

  it('refuses a session the caller cannot read and an auditor (read-only role)', async () => {
    await previewOf(dave, ids.main!, sel(ids.m1!)).expect(404);
    await previewOf(carol, ids.main!, sel(ids.m1!)).expect(403);
  });

  it('refuses an access removed before extraction, and a stale selection digest', async () => {
    await share(ids.main!, ids.dave!);
    const pv = SkillChatDraftPreview.parse(
      (await previewOf(dave, ids.main!, sel(ids.m1!)).expect(200)).body,
    );
    await unshare(ids.main!, ids.dave!);
    await dave
      .post(
        `/v1/cowork-sessions/${ids.main}/skill-drafts`,
        { ...sel(ids.m1!), selectionDigest: pv.selectionDigest },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(404);
    // A digest from another selection is stale.
    const r = await alice
      .post(
        `/v1/cowork-sessions/${ids.main}/skill-drafts`,
        { ...sel(ids.m1!, ids.m2!), selectionDigest: pv.selectionDigest },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(412);
    expect(r.body.code).toBe('precondition_failed');
  });

  it('replays the same key and refuses the same key with a changed body', async () => {
    const body = sel(ids.m2!);
    const pv = SkillChatDraftPreview.parse(
      (await previewOf(alice, ids.main!, body).expect(200)).body,
    );
    const k = randomUUID();
    const url = `/v1/cowork-sessions/${ids.main}/skill-drafts`;
    const a = await alice
      .post(url, { ...body, selectionDigest: pv.selectionDigest }, { ...h, 'Idempotency-Key': k })
      .expect(201);
    const b = await alice
      .post(url, { ...body, selectionDigest: pv.selectionDigest }, { ...h, 'Idempotency-Key': k })
      .expect(201);
    expect(b.body.id).toBe(a.body.id);
    await alice
      .post(
        url,
        { ...sel(ids.m1!), selectionDigest: pv.selectionDigest },
        { ...h, 'Idempotency-Key': k },
      )
      .expect(422);
    await alice.post(url, { ...body, selectionDigest: pv.selectionDigest }, h).expect(400);
  });

  it('refuses redactions that do not fit the message', async () => {
    const r = await previewOf(alice, ids.main!, {
      mode: 'new',
      key: 'secure-notes',
      messages: [{ messageId: ids.m1, redactions: [{ start: 0, end: 9999 }] }],
    }).expect(400);
    expect(JSON.stringify(r.body)).toContain('messages.0.redactions');
  });
});

describe('a draft is private to its author', () => {
  it('a colleague, another tenant and the wrong company see nothing', async () => {
    const url = `/v1/companies/${p.company}/skill-drafts/${ids.draft}`;
    await dave.get(url, h).expect(404);
    await dave.patch(url, { revision: 1, name: 'Mine now' }, h).expect(404);
    await dave
      .post(
        `${url}/submit`,
        { revision: 1, candidateDigest: 'sha256:' + '0'.repeat(64) },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(404);
    const list = SkillChatDraftList.parse(
      (await dave.get(`/v1/companies/${p.company}/skill-drafts`, h).expect(200)).body,
    );
    expect(list.items).toEqual([]);
    await bob.get(url, bh).expect(404);
    await alice.get(`/v1/companies/${ids.otherCompany}/skill-drafts/${ids.draft}`, h).expect(404);
    await carol.patch(url, { revision: 1, name: 'Auditor edit' }, h).expect(403);
    await api.anon.get(url, h).expect(401);
  });

  it('a suspended author loses access to their own draft', async () => {
    await share(ids.main!, ids.dave!);
    const d = await createDraft(dave, ids.main!, sel(ids.m2!));
    await setState(ids.dave!, 'suspended');
    try {
      const r = await dave.get(`/v1/companies/${p.company}/skill-drafts/${d.id}`, h);
      expect([403, 404]).toContain(r.status);
    } finally {
      await setState(ids.dave!, 'active');
    }
    // Source access removed after drafting: the excerpt is cleared and submission is refused.
    await unshare(ids.main!, ids.dave!);
    const after = SkillChatDraft.parse(
      (await dave.get(`/v1/companies/${p.company}/skill-drafts/${d.id}`, h).expect(200)).body,
    );
    expect(after.sources[0]!.available).toBe(false);
    expect(after.sources[0]!.excerpt).toBeNull();
    const r = await dave
      .post(
        `/v1/companies/${p.company}/skill-drafts/${d.id}/submit`,
        { revision: after.revision, candidateDigest: after.candidateDigest },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(409);
    expect(r.body.code).toBe('conflict');
  });

  it('refuses unsafe paths, a wrong candidate digest and a stale revision', async () => {
    const url = `/v1/companies/${p.company}/skill-drafts/${ids.draft}`;
    for (const path of ['../escape.md', '/etc/passwd', 'a\\b.md', 'a//b.md', '.hidden']) {
      const r = await alice
        .patch(url, { revision: 1, files: [{ path, kind: 'instructions', content: 'x' }] }, h)
        .expect(400);
      expect(JSON.stringify(r.body)).toContain('files.0.path');
    }
    await alice
      .patch(
        url,
        {
          revision: 1,
          files: [
            { path: 'SKILL.md', kind: 'instructions', content: 'x' },
            { path: 'skill.md', kind: 'data', content: 'y' },
          ],
        },
        h,
      )
      .expect(400);
    const d = SkillChatDraft.parse((await alice.get(url, h).expect(200)).body);
    const wrong = await alice
      .post(
        `${url}/submit`,
        { revision: d.revision, candidateDigest: 'sha256:' + '0'.repeat(64) },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(409);
    expect(wrong.body.code).toBe('skill_digest_mismatch');
    await alice
      .post(
        `${url}/submit`,
        { revision: d.revision + 5, candidateDigest: d.candidateDigest },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(412);
    expect((await alice.get(url, h).expect(200)).body.state).toBe('open');
  });

  it('row security alone hides drafts, sources and revisions from another member', async () => {
    await asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: tenant }, async (c) => {
      for (const [t, col] of [
        ['skill_chat_drafts', 'id'],
        ['skill_chat_draft_sources', 'draft_id'],
        ['skill_chat_draft_revisions', 'draft_id'],
      ] as const) {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${col} = $1`, [
          ids.draft,
        ]);
        expect(r.rows[0].n, t).toBe(0);
      }
      // A forged insert under another author is refused by policy.
      await expect(
        c.query(
          `INSERT INTO skill_chat_draft_revisions (tenant_id,draft_id,revision,files,created_by)
           VALUES ($1,$2,99,'[]',$3)`,
          [tenant, ids.draft, ids.dave],
        ),
      ).rejects.toThrow();
    });
  });
});
