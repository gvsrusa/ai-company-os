import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  InvitationCreated,
  MemberList,
  SKILL_RUNTIME,
  SKILL_SCHEMA,
  SkillCatalog,
  SkillDetail,
  SkillInstallReceipt,
  SkillPreview,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * Cowork 06 — who may import, approve, assign, exclude, revoke and read versioned skills
 * (ADR-0223). Real PostgreSQL (RLS) and real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member (author), suspended and reinstated below
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;
const pkg = (key: string, text = `Use ${key}.`) => ({
  manifest: {
    schema: SKILL_SCHEMA,
    key,
    name: key,
    version: '1.0.0',
    description: key,
    publisher: { kind: 'company', name: 'Acme' },
    source: { kind: 'company', ref: null },
    requiredTools: ['task_details'],
    inputs: [],
    outputs: [],
    compatibility: { runtime: SKILL_RUNTIME },
    files: [
      {
        path: 'SKILL.md',
        kind: 'instructions',
        digest: sha(text),
        bytes: Buffer.byteLength(text),
      },
    ],
  },
  files: [{ path: 'SKILL.md', content: text }],
});
const builtin = { source: 'builtin', key: 'criteria-check' };
const install = async (co: string, body: object, who = alice, headers = h) => {
  const pv = await who.post(`/v1/companies/${co}/skill-previews`, body, headers);
  if (pv.status !== 200) return pv;
  const p = SkillPreview.parse(pv.body);
  return who.post(
    `/v1/companies/${co}/skill-installations`,
    { ...body, packageDigest: p.packageDigest, priorRevision: p.priorRevision },
    { ...headers, 'Idempotency-Key': randomUUID() },
  );
};
const detail = async (co: string, key: string) =>
  SkillDetail.parse((await alice.get(`/v1/companies/${co}/skills/${key}`, h).expect(200)).body);
const company = async (slug: string, who = alice, t = tenant) =>
  (await who.post(`/v1/tenants/${t}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const agent = async (co: string, slug: string, who = alice, headers = h) =>
  Agent.parse(
    (
      await who
        .post(
          `/v1/companies/${co}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Analyst',
            instructions: 'Read the task first.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          headers,
        )
        .expect(201)
    ).body,
  ).id;
const task = async (co: string) => {
  const project = (
    await alice.post(`/v1/companies/${co}/projects`, { slug: 'work', name: 'Work' }, h).expect(201)
  ).body.id;
  return (
    await alice
      .post(
        `/v1/projects/${project}/tasks`,
        { title: 'T', description: 'D', acceptanceCriteria: ['A'] },
        h,
      )
      .expect(201)
  ).body.id as string;
};
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'skills-sec');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'member'],
    [dave, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.co = await company('sk-main');
  ids.other = await company('sk-other');
  ids.ada = await agent(ids.co, 'ada');
  ids.otto = await agent(ids.other, 'otto');
  ids.task = await task(ids.co);
  ids.otherTask = await task(ids.other);
  expect((await install(ids.co, builtin)).status).toBe(201);
  ids.bobTenant = await createTenant(bob, 'skills-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = await company('bco', bob, ids.bobTenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('versioned skill authority', () => {
  it('requires authentication', async () => {
    await api.anon.get(`/v1/companies/${ids.co}/skills`).set(h).expect(401);
    await api.anon.post(`/v1/companies/${ids.co}/skill-previews`).set(h).send(builtin).expect(401);
    await api.anon.get(`/v1/agents/${ids.ada}/skill-activation`).set(h).expect(401);
  });

  it('lets the auditor read but not import, approve, assign, exclude or revoke', async () => {
    const c = SkillCatalog.parse(
      (await dave.get(`/v1/companies/${ids.co}/skills`, h).expect(200)).body,
    );
    expect([c.canManage, c.canAuthor]).toEqual([false, false]);
    await dave.get(`/v1/companies/${ids.co}/skills/criteria-check`, h).expect(200);
    await dave.get(`/v1/agents/${ids.ada}/skill-activation`, h).expect(200);
    await dave
      .post(`/v1/companies/${ids.co}/skill-previews`, { source: 'company', package: pkg('dx') }, h)
      .expect(403);
    const installed = (await detail(ids.co!, 'criteria-check')).installation!;
    for (const r of [
      await dave.put(
        `/v1/agents/${ids.ada}/skills/criteria-check`,
        { assigned: true },
        { ...h, 'If-Match': '"0"' },
      ),
      await dave.put(`/v1/tasks/${ids.task}/skill-exclusions/criteria-check`, {}, h),
      await dave.post(
        `/v1/companies/${ids.co}/skills/criteria-check/revocations`,
        { versionId: installed.versionId, priorRevision: installed.revision, reason: 'x' },
        h,
      ),
    ])
      expect(r.status).toBe(403);
  });

  it('lets a member draft privately and exclude for a task, but not approve, assign or revoke', async () => {
    const r = await install(ids.co!, { source: 'company', package: pkg('carol-notes') }, carol);
    expect(r.status).toBe(201);
    const draft = SkillInstallReceipt.parse(r.body);
    expect(draft.approved).toBe(false);
    // Another reader does not see the draft at all; the owner (reviewer) does.
    const asDave = SkillCatalog.parse(
      (await dave.get(`/v1/companies/${ids.co}/skills`, h).expect(200)).body,
    );
    expect(asDave.drafts).toEqual([]);
    await dave.get(`/v1/companies/${ids.co}/skills/carol-notes`, h).expect(404);
    expect((await detail(ids.co!, 'carol-notes')).versions).toHaveLength(1);
    const review = {
      versionId: draft.version.id,
      packageDigest: draft.version.packageDigest,
      priorRevision: 0,
    };
    await carol.post(`/v1/companies/${ids.co}/skills/carol-notes/approvals`, review, h).expect(403);
    await carol
      .put(
        `/v1/agents/${ids.ada}/skills/criteria-check`,
        { assigned: true },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(403);
    const installed = (await detail(ids.co!, 'criteria-check')).installation!;
    await carol
      .post(
        `/v1/companies/${ids.co}/skills/criteria-check/revocations`,
        { versionId: installed.versionId, priorRevision: installed.revision, reason: 'x' },
        h,
      )
      .expect(403);
    await carol.put(`/v1/tasks/${ids.task}/skill-exclusions/criteria-check`, {}, h).expect(200);
    await carol.delete(`/v1/tasks/${ids.task}/skill-exclusions/criteria-check`, h).expect(200);
  });

  it('refuses the database write for a member even without the API check', async () => {
    const pg = (await import('pg')).default;
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)`,
        [ids.carol, tenant],
      );
      const code = await c
        .query(
          `INSERT INTO skill_assignments (tenant_id, company_id, agent_id, skill_key, state, revision, updated_by)
           VALUES ($1, $2, $3, 'criteria-check', 'assigned', 1, $4)`,
          [tenant, ids.co, ids.ada, ids.carol],
        )
        .then(
          () => 'written',
          (e: { code?: string }) => e.code,
        );
      expect(code).toBe('42501');
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  });

  it('keeps companies apart: an install, version or task of one company never applies to another', async () => {
    // Installed in ids.co only: the other company's employee cannot be given it.
    const r = await alice.put(
      `/v1/agents/${ids.otto}/skills/criteria-check`,
      { assigned: true },
      { ...h, 'If-Match': '"0"' },
    );
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
    const installed = (await detail(ids.co!, 'criteria-check')).installation!;
    await alice
      .post(
        `/v1/companies/${ids.other}/skills/criteria-check/revocations`,
        { versionId: installed.versionId, priorRevision: 0, reason: 'x' },
        h,
      )
      .expect(404);
    await alice
      .get(`/v1/agents/${ids.ada}/skill-activation?taskId=${ids.otherTask}`, h)
      .expect(404);
    // A version id is pinned to its key: approving it under another key is refused.
    const draft = (await detail(ids.co!, 'carol-notes')).versions[0]!;
    await alice
      .post(
        `/v1/companies/${ids.co}/skills/criteria-check/approvals`,
        { versionId: draft.id, packageDigest: draft.packageDigest, priorRevision: 1 },
        h,
      )
      .expect(404);
    expect((await detail(ids.other!, 'criteria-check')).installation).toBeNull();
  });

  it('refuses stale revisions without writing', async () => {
    const installed = (await detail(ids.co!, 'criteria-check')).installation!;
    const stale = await alice.post(
      `/v1/companies/${ids.co}/skills/criteria-check/revocations`,
      { versionId: installed.versionId, priorRevision: installed.revision - 1, reason: 'x' },
      h,
    );
    expect([stale.status, stale.body.code]).toEqual([412, 'precondition_failed']);
    await alice
      .put(
        `/v1/agents/${ids.ada}/skills/criteria-check`,
        { assigned: true },
        { ...h, 'If-Match': '"7"' },
      )
      .expect(412);
    expect((await detail(ids.co!, 'criteria-check')).installation!.state).toBe('active');
  });

  it('hides everything from another tenant', async () => {
    await bob.get(`/v1/companies/${ids.co}/skills`, bh).expect(404);
    await bob
      .get(`/v1/companies/${ids.co}/skills`, h)
      .expect((r) => expect([403, 404]).toContain(r.status));
    await bob.get(`/v1/companies/${ids.co}/skills/criteria-check`, bh).expect(404);
    await bob.get(`/v1/agents/${ids.ada}/skill-activation`, bh).expect(404);
    await bob.put(`/v1/tasks/${ids.task}/skill-exclusions/criteria-check`, {}, bh).expect(404);
    const r = await install(ids.co!, builtin, bob, bh);
    expect(r.status).toBe(404);
    expect(
      (await bob.get(`/v1/companies/${ids.bobCompany}/skills`, bh).expect(200)).body.installed,
    ).toEqual([]);
  });

  it('a suspended member can do nothing; reinstated, they can read again', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    for (const r of [
      await carol.get(`/v1/companies/${ids.co}/skills`, h),
      await carol.put(`/v1/tasks/${ids.task}/skill-exclusions/criteria-check`, {}, h),
      await install(ids.co!, { source: 'company', package: pkg('late') }, carol),
    ])
      expect([403, 404]).toContain(r.status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    await carol.get(`/v1/companies/${ids.co}/skills`, h).expect(200);
  });
});
