import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  Connection,
  EmployeeMcpGrantView,
  ExecutionPolicy,
  InvitationCreated,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startMcpServer, type TestMcpServer, type TestTool } from '../support/mcp-server.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Cowork 07b — edit one employee's grant to one MCP server (BATCH2.md §07b). Two real MCP servers
 * on loopback offer an overlapping tool name; the grant editor changes exactly one
 * employee/server pair, keeps every other grant (built-ins, HTTP, other servers, stale names), and
 * refuses a stale employee, policy or discovery before any write. The runtime then shows the
 * effective set is what a fresh governed run is given: a read runs, an ungranted tool is not
 * offered, and a high-risk tool becomes an `mcp.call` approval request.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let model: ScriptedModel = new ScriptedModel(() => ({ content: 'Done.' }));
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let p: Portfolio;
let h: Record<string, string>;
let docs: TestMcpServer;
let wiki: TestMcpServer;
const ids: Record<string, string> = {};
const taskQueue = `cowork-mcp-grants-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const docsTools: TestTool[] = [
  { name: 'search', description: 'Search the docs', run: (a) => ({ text: `docs:${a.q}` }) },
  { name: 'create_ticket', description: 'Create a ticket', run: () => ({ text: 'created' }) },
];
const grantPath = (agent: string, conn: string) => `/v1/agents/${agent}/mcp-grants/${conn}`;
const view = async (agent: string, conn: string, who = alice) =>
  EmployeeMcpGrantView.parse((await who.get(grantPath(agent, conn), h).expect(200)).body);
const put = (v: EmployeeMcpGrantView, tools: string[], who = alice) =>
  who.put(
    grantPath(v.agent.id, v.connection.id),
    {
      tools,
      basis: { policyVersion: v.basis.policyVersion, discoveryDigest: v.basis.discoveryDigest },
    },
    ifm(v.version),
  );
const held = async (agent: string) =>
  (await db.su.query<{ t: string[] }>(`SELECT allowed_tools t FROM agents WHERE id=$1`, [agent]))
    .rows[0]!.t;
const verify = async (id: string) =>
  Connection.parse((await alice.post(`/v1/connections/${id}/verify`, {}, h).expect(200)).body);
async function connect(alias: string, url: string) {
  const c = Connection.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/connections`,
          {
            provider: 'mcp',
            alias,
            displayName: alias.toUpperCase(),
            config: { endpointUrl: url },
            allowPrivateNetwork: true,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  return (await verify(c.id)).id;
}
async function hire(slug: string, allowedTools: string[]) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Use the tools you are given.',
          allowedTools,
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function setPolicy(allowedTools: string[]) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  return ExecutionPolicy.parse(
    (
      await alice
        .put(
          `/v1/companies/${p.company}/execution-policy`,
          {
            allowedTools,
            allowedModelRoutes: ['test:scripted'],
            maxSteps: 4,
            maxToolCalls: 6,
            maxTotalTokens: 100_000,
            maxDurationSeconds: 300,
          },
          ifm(cur.version),
        )
        .expect(200)
    ).body,
  );
}

beforeAll(async () => {
  docs = await startMcpServer(docsTools);
  wiki = await startMcpServer([
    { name: 'search', description: 'Search the wiki', run: () => ({ text: 'wiki' }) },
  ]);
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue,
    env: { ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' },
  });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  const tenant = await createTenant(alice, 'cowork-mcp-grants');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  ids.docs = await connect('docs', docs.url);
  ids.wiki = await connect('wiki', wiki.url);
  ids.ada = await hire('ada', ['task_details', 'mcp:wiki:search']);
  // A grant to an HTTP connection that is gone since: kept untouched by every MCP edit below.
  await db.su.query(
    `UPDATE agents SET allowed_tools = allowed_tools || '{http:orders}' WHERE id=$1`,
    [ids.ada],
  );
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await docs?.close();
  await wiki?.close();
});

describe('one employee × one MCP server (Cowork 07b)', () => {
  it('explains requested, discovered, permitted and effective access per tool', async () => {
    const v = await view(ids.ada!, ids.docs!);
    expect(v.connection).toMatchObject({
      alias: 'docs',
      status: 'active',
      discovery: 'discovered',
    });
    expect(v.policy).toEqual({ version: 0, isDefault: true });
    expect(v.basis.discoveryDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(v.canEdit).toBe(true);
    expect(v.otherGrantCount).toBe(3);
    expect(v.tools.map((t) => [t.toolId, t.requested, t.reason, t.risk])).toEqual([
      ['mcp:docs:search', false, 'policy_denies', 'high'],
      ['mcp:docs:create_ticket', false, 'policy_denies', 'high'],
    ]);
    const w = await view(ids.ada!, ids.wiki!);
    expect(w.tools).toEqual([
      expect.objectContaining({ toolId: 'mcp:wiki:search', requested: true, effective: false }),
    ]);
  });

  it('changes only the selected pair and records the change', async () => {
    const v = await view(ids.ada!, ids.docs!);
    const saved = EmployeeMcpGrantView.parse((await put(v, ['search']).expect(200)).body);
    expect(saved.version).toBe(v.version + 1);
    expect(saved.tools.find((t) => t.name === 'search')!.requested).toBe(true);
    // The overlapping name on the other server and every other grant are untouched.
    expect(await held(ids.ada!)).toEqual([
      'task_details',
      'mcp:wiki:search',
      'http:orders',
      'mcp:docs:search',
    ]);
    const [audit] = (
      await db.su.query<{ m: Record<string, unknown> }>(
        `SELECT event_metadata m FROM audit_events WHERE action='agent.updated' AND resource_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [ids.ada],
      )
    ).rows;
    expect(audit!.m).toMatchObject({
      changed: ['allowed_tools'],
      fromVersion: v.version,
      mcpGrant: { connectionId: ids.docs, alias: 'docs', added: ['search'], removed: [] },
    });
    // Saving the same selection again writes nothing.
    const again = await put(saved, ['search']).expect(200);
    expect(again.body.version).toBe(saved.version);
  });

  it('refuses a stale employee before writing; one of two simultaneous edits wins', async () => {
    const v = await view(ids.ada!, ids.docs!);
    const [a, b] = await Promise.all([put(v, ['search', 'create_ticket']), put(v, [], carol)]);
    expect([a.status, b.status].sort()).toEqual([200, 412]);
    const after = await view(ids.ada!, ids.docs!);
    expect(after.version).toBe(v.version + 1);
    expect((await put(v, ['search']).expect(412)).body.code).toBe('precondition_failed');
    await put(after, ['search']).expect(200);
  });

  it('refuses a draft made before the first policy was created', async () => {
    const v = await view(ids.ada!, ids.docs!);
    expect(v.basis.policyVersion).toBe(0);
    const policy = await setPolicy(['task_details', 'mcp:docs:search', 'mcp:docs:create_ticket']);
    const before = await held(ids.ada!);
    const r = await put(v, ['search', 'create_ticket']).expect(412);
    expect(r.body.detail).toMatch(/execution policy changed/);
    expect(await held(ids.ada!)).toEqual(before);
    const fresh = await view(ids.ada!, ids.docs!);
    expect(fresh.basis.policyVersion).toBe(policy.version);
    expect(fresh.tools.find((t) => t.name === 'search')).toMatchObject({
      requested: true,
      policyPermitted: true,
      effective: true,
      reason: 'effective',
    });
  });

  it('refuses a draft after the tool metadata changed under the same name', async () => {
    const v = await view(ids.ada!, ids.docs!);
    docsTools[1]!.description = 'Create a ticket and page the on-call engineer';
    await verify(ids.docs!);
    const r = await put(v, ['search', 'create_ticket']).expect(412);
    expect(r.body.detail).toMatch(/discovered tools/);
    const fresh = await view(ids.ada!, ids.docs!);
    expect(fresh.basis.discoveryDigest).not.toBe(v.basis.discoveryDigest);
    expect(fresh.tools.find((t) => t.name === 'create_ticket')!.description).toMatch(/on-call/);
  });

  it('keeps a removed grant removable after discovery fails, and refuses additions', async () => {
    await wiki.close();
    await alice.post(`/v1/connections/${ids.wiki}/verify`, {}, h).expect(200);
    const v = await view(ids.ada!, ids.wiki!);
    expect(v.connection).toMatchObject({ status: 'failed', discovery: 'failed' });
    expect(v.connection.lastVerifiedAt).not.toBeNull();
    // The last observed tool list is kept, with the time it was observed.
    expect(v.tools).toEqual([
      expect.objectContaining({ name: 'search', discovered: true, reason: 'connection_inactive' }),
    ]);
    const kept = await held(ids.ada!);
    const removed = EmployeeMcpGrantView.parse((await put(v, []).expect(200)).body);
    expect(removed.tools[0]!.requested).toBe(false);
    expect(await held(ids.ada!)).toEqual(kept.filter((t) => t !== 'mcp:wiki:search'));
    await put(removed, ['search']).expect(400);
  });

  it('enforces the 30-tool employee bound across every grant', async () => {
    const bob = await hire('bounded', ['task_details']);
    const filler = Array.from({ length: 28 }, (_, i) => `mcp:gone:t${i}`);
    await db.su.query(`UPDATE agents SET allowed_tools = allowed_tools || $2::text[] WHERE id=$1`, [
      bob,
      filler,
    ]);
    const v = await view(bob, ids.docs!);
    const r = await put(v, ['search', 'create_ticket']).expect(400);
    expect(r.body.errors[0].message).toMatch(/at most 30 tools/);
    await put(v, ['search']).expect(200);
    expect(await held(bob)).toHaveLength(30);
  });

  it(
    'agrees with what a fresh governed run is given: a read runs, an ungranted tool is absent, a high-risk call needs approval',
    { timeout: 120_000 },
    async () => {
      await carol
        .put(
          `/v1/connections/${ids.docs}/tool-policy`,
          { readOnlyTools: ['search'] },
          ifm((await verify(ids.docs!)).version),
        )
        .expect(200);
      const runner = await hire('runner', ['task_details']);
      let v = await view(runner, ids.docs!);
      v = EmployeeMcpGrantView.parse((await put(v, ['search', 'create_ticket']).expect(200)).body);
      expect(v.tools.map((t) => [t.name, t.effective, t.risk, t.approvalRequired])).toEqual([
        ['search', true, 'read', false],
        ['create_ticket', true, 'high', true],
      ]);
      const task = (
        await alice
          .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Look it up' }, h)
          .expect(201)
      ).body;
      await alice
        .post(`/v1/tasks/${task.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(task.version))
        .expect(200);
      let offered: string[] = [];
      model = new ScriptedModel((step, messages) => {
        if (step === 0) {
          offered = messages[0]!.content.match(/mcp__[a-z_-]+/g) ?? [];
          return {
            toolCalls: [
              call('mcp__docs__search', { q: 'refunds' }),
              call('mcp__docs__create_ticket', { title: 'Refund policy' }),
              call('mcp__wiki__search', { q: 'refunds' }),
            ],
          };
        }
        return { content: 'Done.' };
      });
      const before = docs.calls.filter((c) => c.method === 'tools/call').length;
      const run = AgentRun.parse(
        (await alice.post(`/v1/tasks/${task.id}/runs`, { agentId: runner }, h).expect(202)).body,
      );
      const effective = v.tools.filter((t) => t.effective).map((t) => t.toolId);
      expect(run.effectiveTools.filter((t) => t.startsWith('mcp:'))).toEqual([...effective].sort());
      const done = await waitForRun(
        alice,
        h['X-Tenant-Id']!,
        run.id,
        (x) => x.state !== 'queued' && x.state !== 'running',
        100_000,
      );
      expect(done.state).toBe('succeeded');
      expect(new Set(offered)).toEqual(new Set(['mcp__docs__search', 'mcp__docs__create_ticket']));
      // Only the read reached the server; the high-risk call became an approval request.
      expect(
        docs.calls
          .slice(before)
          .filter((c) => c.method === 'tools/call')
          .map((c) => (c.params as { name: string }).name),
      ).toEqual(['search']);
      const ev = await events(alice, h['X-Tenant-Id']!, run.id);
      const pending = ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.approvalRequestId);
      expect(pending.map((e) => e.payload.tool)).toEqual(['mcp:docs:create_ticket']);
      const approval = (
        await alice.get(`/v1/approval-requests/${String(pending[0]!.payload.approvalRequestId)}`, h)
      ).body;
      expect(approval).toMatchObject({ action: 'mcp.call', status: 'pending' });
      // The ungranted tool was never performed.
      expect(
        ev.some((e) => e.type === 'TOOL_SUCCEEDED' && String(e.payload.tool).includes('wiki')),
      ).toBe(false);
    },
  );
});
