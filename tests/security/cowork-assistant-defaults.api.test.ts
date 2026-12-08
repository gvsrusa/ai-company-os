import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AssistantSettings,
  AssistantSettingsList,
  InvitationCreated,
  MemberList,
  ResolvedPickerDefaults,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * Cowork 05b — who may read and change installed assistant settings, order, duplicates and
 * picker defaults (ADR-0222). Real PostgreSQL (RLS) and real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member, suspended and reinstated below
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant, no membership in alice's
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const settingsPath = (agent: string) => `/v1/agents/${agent}/assistant-settings`;
const orderPath = (company: string) => `/v1/companies/${company}/assistant-order`;
const defaultsPath = (company: string) => `/v1/companies/${company}/assistant-defaults`;
const settingsOf = async (agent: string) =>
  AssistantSettings.parse((await alice.get(settingsPath(agent), h).expect(200)).body);
const listOf = async (company: string) =>
  AssistantSettingsList.parse(
    (await alice.get(`/v1/companies/${company}/assistant-settings`, h).expect(200)).body,
  );
const duplicate = (agent: string, body: object, who = alice, headers = h) =>
  who.post(`/v1/agents/${agent}/duplicates`, body, { ...headers, 'Idempotency-Key': randomUUID() });
const reviewed = async (agent: string) => {
  const s = await settingsOf(agent);
  return { sourceRevision: s.agentVersion, sourceSettingsRevision: s.revision };
};
const defaults = (agent: string, projectId: string | null = null, revision = 0) => ({
  agentId: agent,
  projectId,
  revision,
  model: { mode: 'lastUsed' },
  permission: { mode: 'fixed', value: 'ask' },
  reasoning: { mode: 'lastUsed' },
});
const company = async (slug: string, who = alice, t = tenant) =>
  (await who.post(`/v1/tenants/${t}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const agent = async (companyId: string, slug: string, who = alice, headers = h) =>
  Agent.parse(
    (
      await who
        .post(
          `/v1/companies/${companyId}/agents`,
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
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}
const rows = async (sql: string, values: unknown[]) =>
  (await db.su.query<{ n: number }>(sql, values)).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'assistant-sec');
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
  ids.co = await company('as-main');
  ids.other = await company('as-other');
  ids.ada = await agent(ids.co, 'ada');
  ids.rex = await agent(ids.co, 'rex');
  ids.otto = await agent(ids.other, 'otto');
  ids.project = (
    await alice
      .post(`/v1/companies/${ids.co}/projects`, { slug: 'web', name: 'Web' }, h)
      .expect(201)
  ).body.id;
  ids.otherProject = (
    await alice
      .post(`/v1/companies/${ids.other}/projects`, { slug: 'web', name: 'Web' }, h)
      .expect(201)
  ).body.id;
  ids.bobTenant = await createTenant(bob, 'assistant-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = await company('bco', bob, ids.bobTenant);
  ids.bobAgent = await agent(ids.bobCompany, 'bobby', bob, bh);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('assistant settings authority', () => {
  it('requires authentication', async () => {
    await api.anon.get(settingsPath(ids.ada!)).set(h).expect(401);
    await api.anon.patch(settingsPath(ids.ada!)).set(h).send({ avatar: 'eye' }).expect(401);
    await api.anon.post(`/v1/agents/${ids.ada}/duplicates`).set(h).send({}).expect(401);
    await api.anon
      .get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}`)
      .set(h)
      .expect(401);
  });

  it('lets every company reader inspect, but only owners/admins change shared settings', async () => {
    for (const who of [carol, dave]) {
      await who.get(settingsPath(ids.ada!), h).expect(200);
      await who.get(`/v1/companies/${ids.co}/assistant-settings`, h).expect(200);
      await who
        .patch(settingsPath(ids.ada!), { suggestions: ['x'] }, { ...h, 'If-Match': '"0"' })
        .expect(403);
      await who
        .patch(settingsPath(ids.ada!), { enabled: false }, { ...h, 'If-Match': '"0"' })
        .expect(403);
      const list = await listOf(ids.co!);
      await who
        .put(
          orderPath(ids.co!),
          { revision: list.orderRevision, agentIds: list.items.map((i) => i.agentId) },
          h,
        )
        .expect(403);
      await duplicate(
        ids.ada!,
        { ...(await reviewed(ids.ada!)), slug: 'ada-x', name: 'X' },
        who,
      ).expect(403);
    }
    const s = await settingsOf(ids.ada!);
    expect(s).toMatchObject({ revision: 0, suggestions: [], status: 'active' });
    expect(
      await rows(`SELECT count(*)::int AS n FROM agents WHERE company_id = $1`, [ids.co]),
    ).toBe(2);
  });

  it('refuses the database write for a member even without the API check', async () => {
    const write = async (sql: string, values: unknown[]) => {
      const c = new (await import('pg')).default.Client({ connectionString: db.runtimeUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `SELECT set_config('app.user_id',$1,true),set_config('app.tenant_id',$2,true)`,
          [ids.carol, tenant],
        );
        return await c.query(sql, values).then(
          (r) => r.rowCount,
          (e: { code?: string }) => e.code,
        );
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    expect(
      await write(
        `INSERT INTO assistant_settings (tenant_id, company_id, agent_id, suggestions, updated_by)
         VALUES ($1, $2, $3, '{x}', $4)`,
        [tenant, ids.co, ids.ada, ids.carol],
      ),
    ).toBe('42501');
    expect(
      await write(
        `INSERT INTO assistant_orders (tenant_id, company_id, updated_by) VALUES ($1, $2, $3)`,
        [tenant, ids.co, ids.carol],
      ),
    ).toBe('42501');
  });

  it('hides another tenant and another company’s employees', async () => {
    await bob.get(settingsPath(ids.ada!), bh).expect(404);
    await bob.get(settingsPath(ids.ada!), h).expect(404);
    await alice.get(settingsPath(ids.bobAgent!), h).expect(404);
    await alice
      .patch(settingsPath(ids.bobAgent!), { avatar: 'eye' }, { ...h, 'If-Match': '"0"' })
      .expect(404);
    await duplicate(ids.bobAgent!, {
      sourceRevision: 1,
      sourceSettingsRevision: 0,
      slug: 'stolen',
      name: 'Stolen',
    }).expect(404);
    await bob
      .put(orderPath(ids.co!), { revision: 0, agentIds: [ids.ada, ids.rex] }, bh)
      .expect(404);
    // An order for one company cannot name another company's employee.
    await alice
      .put(orderPath(ids.co!), { revision: 0, agentIds: [ids.ada, ids.otto] }, h)
      .expect(412);
    expect(
      await rows(`SELECT count(*)::int AS n FROM agents WHERE tenant_id = $1`, [ids.bobTenant]),
    ).toBe(1);
  });

  it('never accepts grants, status or authority fields in a settings change or duplicate', async () => {
    for (const body of [
      { allowedTools: ['run_tests'] },
      { status: 'active' },
      { modelRoutes: ['openai:gpt-4.1'] },
      { emoji: 'AB' },
      { suggestions: Array(7).fill('x') },
    ])
      await alice.patch(settingsPath(ids.ada!), body, { ...h, 'If-Match': '"0"' }).expect(400);
    const r = await reviewed(ids.ada!);
    for (const extra of [
      { allowedTools: ['run_tests'] },
      { workerPoolId: ids.co },
      { companyId: ids.other },
    ])
      await duplicate(ids.ada!, { ...r, slug: 'ada-y', name: 'Y', ...extra }).expect(400);
  });
});

describe('picker defaults are personal', () => {
  it('lets a member save their own and keeps them from everyone else', async () => {
    const saved = ResolvedPickerDefaults.parse(
      (await carol.put(defaultsPath(ids.co!), defaults(ids.ada!, ids.project!), h).expect(200))
        .body,
    );
    expect(saved.revision).toBe(1);
    // The owner, in the same tenant and destination, sees only their own (none).
    const mine = await alice
      .get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}&projectId=${ids.project}`, h)
      .expect(200);
    expect(mine.body.revision).toBe(0);
    expect(
      await rows(`SELECT count(*)::int AS n FROM assistant_picker_defaults WHERE user_id = $1`, [
        ids.carol,
      ]),
    ).toBe(1);
  });

  it('refuses an auditor’s write, a foreign tenant and mismatched company/project/employee ids', async () => {
    await dave.get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}`, h).expect(200);
    await dave.put(defaultsPath(ids.co!), defaults(ids.ada!), h).expect(403);
    await bob.get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}`, bh).expect(404);
    await bob.put(defaultsPath(ids.co!), defaults(ids.ada!), h).expect(404);
    // Employee of another company, project of another company.
    await alice.get(`${defaultsPath(ids.co!)}?agentId=${ids.otto}`, h).expect(404);
    await alice.put(defaultsPath(ids.co!), defaults(ids.otto!), h).expect(404);
    await alice
      .get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}&projectId=${ids.otherProject}`, h)
      .expect(404);
    await alice.put(defaultsPath(ids.co!), defaults(ids.ada!, ids.otherProject!), h).expect(404);
    await alice.put(defaultsPath(ids.co!), defaults(ids.bobAgent!), h).expect(404);
    await alice.get(`${defaultsPath(ids.co!)}?agentId=nope`, h).expect(400);
    await alice
      .put(defaultsPath(ids.co!), { ...defaults(ids.ada!), userId: ids.carol }, h)
      .expect(400);
  });

  it('refuses a stale revision and hides everything from a suspended member until reinstated', async () => {
    await carol.put(defaultsPath(ids.co!), defaults(ids.ada!, ids.project!, 0), h).expect(412);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    for (const r of [
      await carol.get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}&projectId=${ids.project}`, h),
      await carol.put(defaultsPath(ids.co!), defaults(ids.ada!, ids.project!, 1), h),
      await carol.get(settingsPath(ids.ada!), h),
    ])
      expect([403, 404]).toContain(r.status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    const back = await carol
      .get(`${defaultsPath(ids.co!)}?agentId=${ids.ada}&projectId=${ids.project}`, h)
      .expect(200);
    expect(back.body.revision).toBe(1);
  });
});
