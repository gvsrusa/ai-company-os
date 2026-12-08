import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Connection,
  EmployeeMcpGrantView,
  InvitationCreated,
  MemberList,
  RunMandate,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startMcpServer, type TestMcpServer } from '../support/mcp-server.js';

/**
 * Cowork 07b — who may read and edit one employee's MCP grant, and what a caller can never make
 * the editor do (BATCH2.md §07b). Real PostgreSQL (RLS), real Keycloak tokens and a real MCP
 * server on loopback. No worker serves the queue: runs started here stay as the API recorded them.
 */
let db: TestDatabase;
let api: RustTestApi;
let mcp: TestMcpServer;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, suspended below
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const grantPath = (agent: string, conn: string) => `/v1/agents/${agent}/mcp-grants/${conn}`;
const view = async (agent = ids.ada!, conn = ids.docs!) =>
  EmployeeMcpGrantView.parse((await alice.get(grantPath(agent, conn), h).expect(200)).body);
const body = (v: EmployeeMcpGrantView, tools: string[]) => ({
  tools,
  basis: { policyVersion: v.basis.policyVersion, discoveryDigest: v.basis.discoveryDigest },
});
const held = async (agent = ids.ada!) =>
  (await db.su.query<{ t: string[] }>(`SELECT allowed_tools t FROM agents WHERE id=$1`, [agent]))
    .rows[0]!.t;
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}
async function connect(company: string, alias: string, as = alice, headers = h) {
  const c = Connection.parse(
    (
      await as
        .post(
          `/v1/companies/${company}/connections`,
          {
            provider: 'mcp',
            alias,
            displayName: alias,
            config: { endpointUrl: mcp.url },
            allowPrivateNetwork: true,
          },
          headers,
        )
        .expect(201)
    ).body,
  );
  return Connection.parse(
    (await as.post(`/v1/connections/${c.id}/verify`, {}, headers).expect(200)).body,
  ).id;
}
async function hire(company: string, slug: string, as = alice, headers = h) {
  return (
    await as
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Be careful.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        headers,
      )
      .expect(201)
  ).body.id as string;
}

beforeAll(async () => {
  mcp = await startMcpServer([
    { name: 'search', description: 'Search', run: () => ({ text: 'ok' }) },
    { name: 'delete_all', description: 'Delete everything', run: () => ({ text: 'gone' }) },
  ]);
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-mcp-grants-sec-${randomUUID()}`,
    env: { ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-mcp-grants-sec');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  ids.docs = await connect(p.company, 'docs');
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'mcp:docs:search', 'mcp:docs:delete_all'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  ids.ada = await hire(p.company, 'ada');
  // A second company in the same tenant with its own server and employee.
  ids.other = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id;
  ids.otherDocs = await connect(ids.other, 'docs');
  ids.otto = await hire(ids.other, 'otto');
  // Another tenant.
  bh = { 'X-Tenant-Id': await createTenant(bob, 'cowork-mcp-grants-other') };
  const bp = await seedPortfolio(bob, bh['X-Tenant-Id']!, 'other');
  ids.bobDocs = await connect(bp.company, 'docs', bob, bh);
  ids.bobAgent = await hire(bp.company, 'bobby', bob, bh);
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await mcp?.close();
});

describe('employee MCP grant authority (Cowork 07b)', () => {
  it('requires a signed-in member of the tenant', async () => {
    await api.anon.get(grantPath(ids.ada!, ids.docs!), h).expect(401);
    await bob.get(grantPath(ids.ada!, ids.docs!), bh).expect(404);
    await bob.get(grantPath(ids.ada!, ids.docs!), h).expect(404); // no membership: not disclosed
    const v = await view();
    await bob
      .put(grantPath(ids.ada!, ids.docs!), body(v, ['search']), {
        ...bh,
        'If-Match': `"${v.version}"`,
      })
      .expect(404);
    // Bob's own pair is invisible to alice.
    await alice.get(grantPath(ids.bobAgent!, ids.bobDocs!), h).expect(404);
    await alice.get(grantPath('not-a-uuid', ids.docs!), h).expect(400);
  });

  it('lets an auditor read without edit authority and refuses read-only roles a write', async () => {
    const seen = EmployeeMcpGrantView.parse(
      (await carol.get(grantPath(ids.ada!, ids.docs!), h).expect(200)).body,
    );
    expect(seen.canEdit).toBe(false);
    for (const who of [carol, dave])
      await who
        .put(grantPath(ids.ada!, ids.docs!), body(seen, ['search']), ifm(seen.version))
        .expect(403);
    expect(await held()).toEqual(['task_details']);
  });

  it('hides the grant from a suspended member', async () => {
    await dave.get(grantPath(ids.ada!, ids.docs!), h).expect(200);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    const r = await dave.get(grantPath(ids.ada!, ids.docs!), h);
    expect([403, 404]).toContain(r.status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
  });

  it('refuses an employee and a server of different companies in the same tenant', async () => {
    await alice.get(grantPath(ids.ada!, ids.otherDocs!), h).expect(404);
    await alice.get(grantPath(ids.otto!, ids.docs!), h).expect(404);
    const v = await view();
    await alice
      .put(grantPath(ids.ada!, ids.otherDocs!), body(v, ['search']), ifm(v.version))
      .expect(404);
    expect(await held()).toEqual(['task_details']);
  });

  it('never accepts a caller-supplied alias, tool id or extra field', async () => {
    const v = await view();
    const path = grantPath(ids.ada!, ids.docs!);
    for (const bad of [
      body(v, ['mcp:docs:search']),
      body(v, ['mcp:other:search']),
      { ...body(v, ['search']), alias: 'other' },
      { ...body(v, ['search']), connectionId: ids.otherDocs },
      { tools: ['search'], basis: { ...body(v, []).basis, alias: 'other' } },
    ])
      await alice.put(path, bad, ifm(v.version)).expect(400);
    await alice.put(path, body(v, ['search']), h).expect(428);
    expect(await held()).toEqual(['task_details']);
  });

  it('refuses a tool the server never offered', async () => {
    const v = await view();
    const r = await alice
      .put(grantPath(ids.ada!, ids.docs!), body(v, ['search', 'exfiltrate']), ifm(v.version))
      .expect(400);
    expect(r.body.errors).toEqual([
      { path: 'tools.1', message: 'exfiltrate was not discovered on this server' },
    ]);
    expect(await held()).toEqual(['task_details']);
  });

  it('a risk change after review is stale; a high-risk grant still needs approval', async () => {
    const v = await view();
    // An admin marks delete_all read-only after the draft was made: the reviewed risk is stale.
    const conn = Connection.parse(
      (await alice.get(`/v1/companies/${p.company}/connections`, h).expect(200)).body.items.find(
        (c: { id: string }) => c.id === ids.docs,
      ),
    );
    await alice
      .put(
        `/v1/connections/${ids.docs}/tool-policy`,
        { readOnlyTools: ['search'] },
        ifm(conn.version),
      )
      .expect(200);
    await alice
      .put(grantPath(ids.ada!, ids.docs!), body(v, ['search', 'delete_all']), ifm(v.version))
      .expect(412);
    expect(await held()).toEqual(['task_details']);
    const fresh = await view();
    const saved = EmployeeMcpGrantView.parse(
      (
        await alice
          .put(
            grantPath(ids.ada!, ids.docs!),
            body(fresh, ['search', 'delete_all']),
            ifm(fresh.version),
          )
          .expect(200)
      ).body,
    );
    expect(saved.tools.map((t) => [t.name, t.risk, t.approvalRequired, t.effective])).toEqual([
      ['search', 'read', false, true],
      ['delete_all', 'high', true, true],
    ]);
  });

  it('a grant widened under an existing mandate needs new consent before a run starts', async () => {
    const builder = await hire(p.company, 'builder');
    const reviewer = await hire(p.company, 'reviewer');
    const repo = (
      await alice
        .post(
          `/v1/applications/${p.analyticsApp}/repositories`,
          { url: 'https://github.com/acme/mcp-grants' },
          h,
        )
        .expect(201)
    ).body.id as string;
    const task = (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          {
            title: 'Mandated work',
            description: 'Do it.',
            acceptanceCriteria: ['Done'],
            repositoryId: repo,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [task]);
    const m = RunMandate.parse(
      (
        await alice
          .post(
            `/v1/tasks/${task}/mandates`,
            {
              agentId: builder,
              reviewerAgentId: reviewer,
              permittedOperations: ['implement', 'request_review'],
              budgetMicros: 900_000,
              reviewShareMicros: 300_000,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(201)
      ).body,
    );
    expect(m.connectorTools).toEqual([]);
    const v = await view(builder);
    await alice.put(grantPath(builder, ids.docs!), body(v, ['search']), ifm(v.version)).expect(200);
    const refused = await alice.post(
      `/v1/tasks/${task}/runs`,
      { agentId: builder, mandateId: m.id },
      { ...h, 'Idempotency-Key': randomUUID() },
    );
    expect([refused.status, refused.body.code]).toEqual([409, 'mandate_change_requires_consent']);
    expect(refused.body.detail).toMatch(/mcp:docs:search/);
  });
});
