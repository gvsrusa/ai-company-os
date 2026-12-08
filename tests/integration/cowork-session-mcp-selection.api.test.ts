import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Connection,
  CoworkSessionCreated,
  EmployeeMcpGrantView,
  ExecutionPolicy,
  McpIntakeApplyReceipt,
  McpIntakeReview,
  McpOAuthState,
  SessionMcpCleanupReceipt,
  SessionMcpSelectionView,
  Task,
  TurnCreated,
  TurnPreview,
  type SessionMcpSelectionView as View,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startMcpServer, type TestMcpServer } from '../support/mcp-server.js';
import { startOAuthMcpServer, type OAuthMcpServer } from '../support/mcp-oauth-server.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Cowork 07d (ADR-0224 addendum): narrow MCP tools for one session and remove its runtime
 * configuration. Real PostgreSQL (RLS as app_runtime, the invocation check as aicos_worker),
 * Keycloak tokens, Temporal and the Rust workflows with a scripted model calling two real
 * loopback MCP servers — one plain, one behind the controlled OAuth server (ADR-0224). Two
 * sessions use the same employee. The superuser only marks tasks ready and, to stand in for a
 * lost backend acknowledgement, marks one receipt pending.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker | undefined;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let docs: TestMcpServer;
let oauth: OAuthMcpServer;
let agent: string;
let model = new ScriptedModel(() => ({ content: 'Done.' }));
const queue = `session-mcp-${randomUUID()}`;
const ids: Record<string, string> = {};
const WEB = 'http://localhost:3000';
const K1 = randomBytes(32).toString('base64');
const SEARCH = 'mcp:docs:search';
const FETCH = 'mcp:docs:fetch';
const LOOKUP = 'mcp:vault:lookup';

/** Set by a test: runs inside the docs server's search before it answers. */
let onSearch: (() => void) | null = null;
let searchAnsweredAt = 0;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sel = (sid: string) => `/v1/cowork-sessions/${sid}/mcp-selection/${agent}`;
const read = async (sid: string) =>
  SessionMcpSelectionView.parse((await alice.get(sel(sid), h).expect(200)).body);
const put = (v: View, mode: 'inherited' | 'explicit', tools: string[], basis = v.basis) =>
  alice.put(sel(v.sessionId), { mode, tools, basis }, ifm(v.version));
const exclusions = (v: View) =>
  Object.fromEntries(v.servers.flatMap((s) => s.tools).map((t) => [t.toolId, t.exclusion]));
const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];
const session = async (title: string) =>
  CoworkSessionCreated.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          h,
        )
        .expect(201)
    ).body,
  ).session.id;
const readyTask = async (title: string) => {
  const t = Task.parse(
    (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title }, h).expect(201)).body,
  );
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
  return t.id;
};
const preview = async (sid: string, task: string) => {
  const r = await alice.post(
    `/v1/cowork-sessions/${sid}/turns/preview`,
    { command: { name: 'run', taskId: task, agentId: agent } },
    h,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return TurnPreview.parse(r.body);
};
const send = (sid: string, task: string, v: TurnPreview) =>
  alice.post(
    `/v1/cowork-sessions/${sid}/turns`,
    {
      clientSendId: randomUUID(),
      expectedRevision: v.sessionRevision,
      body: 'Please look it up.',
      command: { name: 'run', taskId: task, agentId: agent },
      effectDigest: v.effectDigest,
    },
    h,
  );
async function turn(sid: string, title: string) {
  const task = await readyTask(title);
  const r = await send(sid, task, await preview(sid, task));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return TurnCreated.parse(r.body).turn;
}
const finished = (run: string) =>
  waitForRun(alice, tenant, run, (x) => x.state !== 'queued' && x.state !== 'running', 100_000);
/** The worker's own check, as the execution worker runs it: aicos_worker with the run context. */
async function workerCheck(run: string, tool: string, client?: pg.Client) {
  const c = client ?? new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  if (!client) await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id',$1,true),set_config('app.run_id',$2,true),
              set_config('app.spend_ledger','1',true)`,
      [tenant, run],
    );
    const r = await c.query<{ v: { applies: boolean; allowed?: boolean; reason: string | null } }>(
      `SELECT auth.cowork_session_mcp_invocation($1) v`,
      [tool],
    );
    if (!client) await c.query('COMMIT');
    return r.rows[0]!.v;
  } finally {
    if (!client) await c.end();
  }
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  docs = await startMcpServer([
    {
      name: 'search',
      description: 'Search the docs',
      run: async (a) => {
        const hook = onSearch;
        onSearch = null;
        if (hook) {
          hook();
          await new Promise((r) => setTimeout(r, 1500));
        }
        searchAnsweredAt = Date.now();
        return { text: `docs:${String(a.q)}` };
      },
    },
    { name: 'fetch', description: 'Fetch a page', run: () => ({ text: 'page' }) },
  ]);
  oauth = await startOAuthMcpServer([{ name: 'lookup', description: 'Look up a record' }]);
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: queue,
    env: {
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      MCP_OAUTH_REDIRECT_ORIGINS: WEB,
    },
  });
  worker = await startTestWorker(db, queue, () => model);
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'session-mcp');
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  // A plain server, verified, with both tools read-only (they run without an approval).
  const d = Connection.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/connections`,
          {
            provider: 'mcp',
            alias: 'docs',
            displayName: 'Docs',
            config: { endpointUrl: docs.url },
            allowPrivateNetwork: true,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.docs = d.id;
  const dv = Connection.parse(
    (await alice.post(`/v1/connections/${d.id}/verify`, {}, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/connections/${d.id}/tool-policy`,
      { readOnlyTools: ['search', 'fetch'] },
      ifm(dv.version),
    )
    .expect(200);
  // An OAuth server imported through intake, authorized once, verified.
  const review = McpIntakeReview.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/mcp-intake/preview`,
          {
            source: 'json',
            document: JSON.stringify({ mcpServers: { vault: { type: 'http', url: oauth.url } } }),
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.vault = McpIntakeApplyReceipt.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/mcp-intake/${review.id}/apply`,
          { digest: review.digest, keys: ['e1'] },
          h,
        )
        .expect(201)
    ).body,
  ).created[0]!.connectionId;
  const start = McpOAuthState.parse(
    (
      await alice
        .post(
          `/v1/connections/${ids.vault}/oauth/start`,
          {
            clientId: 'aicos-test-client',
            redirectUri: `${WEB}/t/${tenant}/c/${p.company}/integrations/mcp/intake/oauth/callback`,
            reviewId: null,
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(`/v1/connections/${ids.vault}/oauth/callback`, oauth.approve(start.authorizationUrl), h)
    .expect(200);
  const vv = Connection.parse(
    (await alice.post(`/v1/connections/${ids.vault}/verify`, {}, h).expect(200)).body,
  );
  expect(vv.status).toBe('active');
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', SEARCH, FETCH, LOOKUP],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Researcher',
          instructions: 'Use the tools you are given.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  for (const [conn, tools] of [
    [ids.docs, ['search', 'fetch']],
    [ids.vault, ['lookup']],
  ] as const) {
    const g = EmployeeMcpGrantView.parse(
      (await alice.get(`/v1/agents/${agent}/mcp-grants/${conn}`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/agents/${agent}/mcp-grants/${conn}`,
        {
          tools,
          basis: { policyVersion: g.basis.policyVersion, discoveryDigest: g.basis.discoveryDigest },
        },
        ifm(g.version),
      )
      .expect(200);
  }
  ids.a = await session('Narrowed research');
  ids.b = await session('Open research');
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await docs?.close();
  await oauth?.close();
});

describe('Cowork 07d: one session narrows, the grant and its sibling do not change', () => {
  it('inherits the employee’s effective tools until narrowed', async () => {
    const v = await read(ids.a!);
    expect(v.selection).toMatchObject({ mode: 'inherited', tools: [], revision: 0, generation: 0 });
    expect(v.version).toBe(0);
    expect(v.role).toBe('owner');
    expect(v.canEdit).toBe(true);
    expect(v.effectiveTools).toEqual([FETCH, SEARCH, LOOKUP]);
    expect(v.servers.map((s) => [s.alias, s.transport])).toEqual([
      ['docs', 'streamable_http'],
      ['vault', 'streamable_http'],
    ]);
    expect(v.backends).toEqual([
      expect.objectContaining({ backend: 'hosted', state: 'applied', reason: 'inherited' }),
      expect.objectContaining({
        backend: 'codex_exec',
        state: 'incompatible',
        reason: 'transport_unsupported',
      }),
    ]);
    expect(v.ended).toBeNull();
  });

  it('narrows one session with a versioned, reviewed change; nothing else moves', async () => {
    const grantBefore = (
      await q<{ t: string[] }>(`SELECT allowed_tools t FROM agents WHERE id=$1`, [agent])
    )[0]!.t;
    const v = await read(ids.a!);
    // A tool the employee is not granted cannot be added: a session only narrows.
    const wider = await put(v, 'explicit', [SEARCH, 'mcp:docs:nope']);
    expect(wider.status).toBe(400);
    expect(wider.body.code).toBe('validation_failed');
    expect(JSON.stringify(wider.body)).toContain('not granted');
    // Stale basis: the policy version the person reviewed is not the current one.
    const stale = await put(v, 'explicit', [SEARCH], {
      ...v.basis,
      policyVersion: v.basis.policyVersion + 1,
    });
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('session_mcp_selection_stale');
    const r = await put(v, 'explicit', [SEARCH]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers.etag).toBe('"1"');
    const a = SessionMcpSelectionView.parse(r.body);
    expect(a.selection).toMatchObject({
      mode: 'explicit',
      tools: [SEARCH],
      revision: 1,
      generation: 1,
    });
    expect(a.effectiveTools).toEqual([SEARCH]);
    expect(exclusions(a)).toEqual({
      [SEARCH]: null,
      [FETCH]: 'deselected',
      [LOOKUP]: 'deselected',
    });
    const hosted = a.backends.find((b) => b.backend === 'hosted')!;
    expect(hosted).toMatchObject({ state: 'applied', generation: 1, fencedAt: null });
    expect(hosted.acknowledgedAt).not.toBeNull();
    expect(hosted.configDigest).toMatch(/^sha256:/);
    // The same revision cannot be written twice.
    const again = await put(v, 'explicit', [FETCH]);
    expect(again.status).toBe(412);
    expect(again.body.code).toBe('precondition_failed');
    // The employee grant and the sibling session are untouched.
    expect(
      (await q<{ t: string[] }>(`SELECT allowed_tools t FROM agents WHERE id=$1`, [agent]))[0]!.t,
    ).toEqual(grantBefore);
    const b = await read(ids.b!);
    expect(b.selection.mode).toBe('inherited');
    expect(b.effectiveTools).toEqual([FETCH, SEARCH, LOOKUP]);
    // History and receipts: one revision; receipts hold references only, never a token.
    expect(
      await q(
        `SELECT revision, generation, mode, tools FROM cowork_session_mcp_selection_revisions
                WHERE session_id=$1`,
        [ids.a],
      ),
    ).toEqual([{ revision: 1, generation: 1, mode: 'explicit', tools: [SEARCH] }]);
    const receipts = await q<{ backend: string; configuration: { tools: string[] } }>(
      `SELECT backend, state, configuration FROM cowork_session_mcp_backend_receipts
        WHERE session_id=$1 ORDER BY backend`,
      [ids.a],
    );
    expect(receipts.map((x) => [x.backend, x.configuration.tools])).toEqual([
      ['codex_exec', []],
      ['hosted', [SEARCH]],
    ]);
    const leaks = await q(
      `SELECT 1 FROM cowork_session_mcp_backend_receipts WHERE configuration::text LIKE ANY($1)`,
      [oauth.accessTokens().map((t) => `%${t}%`)],
    );
    expect(leaks).toHaveLength(0);
  });

  it('an explicit empty selection permits zero MCP tools; the composer consumes the set', async () => {
    const task = await readyTask('Compare the docs');
    const before = await preview(ids.a!, task);
    expect(before.effect.effectiveTools.filter((t) => t.startsWith('mcp:'))).toEqual([SEARCH]);
    const empty = SessionMcpSelectionView.parse(
      (await put(await read(ids.a!), 'explicit', []).expect(200)).body,
    );
    expect(empty.selection).toMatchObject({ tools: [], revision: 2, generation: 2 });
    expect(empty.effectiveTools).toEqual([]);
    expect(empty.backends.find((b) => b.backend === 'codex_exec')).toMatchObject({
      state: 'skipped',
      reason: 'nothing_selected',
    });
    const narrowed = await preview(ids.a!, task);
    expect(narrowed.effect.effectiveTools).toEqual(['task_details']);
    expect(narrowed.effect.toolRevision).not.toBe(before.effect.toolRevision);
    const sibling = await preview(ids.b!, task);
    expect(sibling.effect.effectiveTools.filter((t) => t.startsWith('mcp:')).sort()).toEqual([
      FETCH,
      SEARCH,
      LOOKUP,
    ]);
    // A review made before a selection change is stale: nothing runs.
    await put(await read(ids.a!), 'explicit', [SEARCH]).expect(200);
    const late = await send(ids.a!, task, narrowed);
    expect(late.status).toBe(412);
    expect(late.body.code).toBe('session_turn_preview_stale');
    // Older generations were fenced before the newer were recorded.
    const gens = await q<{ generation: number; fenced: boolean }>(
      `SELECT generation, fenced_at IS NOT NULL fenced FROM cowork_session_mcp_backend_receipts
        WHERE session_id=$1 AND backend='hosted' ORDER BY generation`,
      [ids.a],
    );
    expect(gens).toEqual([
      { generation: 1, fenced: true },
      { generation: 2, fenced: true },
      { generation: 3, fenced: false },
    ]);
  });

  it('refuses a selection reviewed against stale discovery', async () => {
    const v = await read(ids.b!);
    const c = Connection.parse(
      (await alice.post(`/v1/connections/${ids.docs}/verify`, {}, h).expect(200)).body,
    );
    // Discovery now marks fetch as high-risk: what the person reviewed no longer holds.
    await alice
      .put(`/v1/connections/${ids.docs}/tool-policy`, { readOnlyTools: ['search'] }, ifm(c.version))
      .expect(200);
    const r = await put(v, 'explicit', [SEARCH]);
    expect(r.status).toBe(412);
    expect(r.body.code).toBe('session_mcp_selection_stale');
    expect((await read(ids.b!)).selection.revision).toBe(0);
  });
});

describe('Cowork 07d: every invocation is checked again', () => {
  it(
    'denies the deselected call in one session while the sibling session’s call runs',
    { timeout: 150_000 },
    async () => {
      const tools = (messages: unknown[]) =>
        (messages as { role: string }[]).filter((m) => m.role === 'tool').length;
      model = new ScriptedModel((_s, messages) =>
        tools(messages) === 0
          ? {
              toolCalls: [
                call('mcp__docs__fetch', {}),
                call('mcp__docs__search', { q: 'refunds' }),
              ],
            }
          : { content: 'Done.' },
      );
      const before = docs.calls.length;
      const t = await turn(ids.a!, 'Look up refunds');
      // The run itself was given the deselected tool (the employee holds it): the session decides.
      expect(
        (
          await q<{ t: string[] }>(`SELECT effective_tools t FROM agent_runs WHERE id=$1`, [
            t.runId,
          ])
        )[0]!.t,
      ).toContain(FETCH);
      expect((await finished(t.runId)).state).toBe('succeeded');
      const ev = await events(alice, tenant, t.runId);
      const rejected = ev.filter((e) => e.type === 'TOOL_REJECTED');
      expect(rejected.map((e) => String(e.payload.reason))).toEqual([
        expect.stringContaining('(deselected)'),
      ]);
      expect(
        docs.calls
          .slice(before)
          .filter((c) => c.method === 'tools/call')
          .map((c) => (c.params as { name: string }).name),
      ).toEqual(['search']);
      ids.runA = t.runId;
    },
  );

  it(
    'a deselection waits for the in-flight call, and the next call is denied',
    { timeout: 150_000 },
    async () => {
      const tools = (messages: unknown[]) =>
        (messages as { role: string }[]).filter((m) => m.role === 'tool').length;
      model = new ScriptedModel((_s, messages) => {
        const n = tools(messages);
        if (n === 0) return { toolCalls: [call('mcp__docs__search', { q: 'one' })] };
        if (n === 1) return { toolCalls: [call('mcp__docs__search', { q: 'two' })], delayMs: 300 };
        return { content: 'Done.' };
      });
      const reviewed = await read(ids.b!);
      let putDone: Promise<{ status: number; at: number }> | undefined;
      onSearch = () => {
        putDone = put(reviewed, 'explicit', []).then((r) => ({ status: r.status, at: Date.now() }));
      };
      const before = docs.calls.length;
      const t = await turn(ids.b!, 'Search twice');
      expect((await finished(t.runId)).state).toBe('succeeded');
      expect(putDone).toBeDefined();
      const done = await putDone!;
      expect(done.status).toBe(200);
      // The change committed only after the in-flight call had its answer.
      expect(done.at).toBeGreaterThanOrEqual(searchAnsweredAt);
      const ev = await events(alice, tenant, t.runId);
      expect(ev.filter((e) => e.type === 'TOOL_SUCCEEDED').map((e) => e.payload.tool)).toEqual([
        SEARCH,
      ]);
      expect(
        ev.filter((e) => e.type === 'TOOL_REJECTED').map((e) => String(e.payload.reason)),
      ).toEqual([expect.stringContaining('(deselected)')]);
      expect(
        docs.calls.slice(before).filter((c) => c.method === 'tools/call'),
        JSON.stringify(docs.calls.slice(before)),
      ).toHaveLength(1);
      const b = await read(ids.b!);
      expect(b.effectiveTools).toEqual([]);
      expect(b.liveTurns).toEqual([]);
    },
  );

  it(
    'a revoked OAuth connection is denied at its next call though the run still lists it',
    { timeout: 150_000 },
    async () => {
      model = new ScriptedModel(() => ({ content: 'Done.' }));
      ids.c = await session('Vault research');
      const t = await turn(ids.c, 'Check the vault');
      await finished(t.runId);
      expect(await workerCheck(t.runId, LOOKUP)).toMatchObject({ applies: true, allowed: true });
      await alice.post(`/v1/connections/${ids.vault}/oauth/revoke`, {}, h).expect(200);
      expect(
        (
          await q<{ t: string[] }>(`SELECT effective_tools t FROM agent_runs WHERE id=$1`, [
            t.runId,
          ])
        )[0]!.t,
      ).toContain(LOOKUP);
      expect(await workerCheck(t.runId, LOOKUP)).toMatchObject({
        applies: true,
        allowed: false,
        reason: 'connection_inactive',
      });
      const v = await read(ids.c);
      expect(exclusions(v)[LOOKUP]).toBe('connection_inactive');
      expect(v.effectiveTools).not.toContain(LOOKUP);
      // A run that no session started is not narrowed by this check.
      expect(await workerCheck(randomUUID(), SEARCH)).toEqual({ applies: false });
    },
  );

  it('a stale or missing backend acknowledgement grants nothing', async () => {
    expect(await workerCheck(ids.runA!, SEARCH)).toMatchObject({ allowed: true, generation: 3 });
    await db.su.query(
      `UPDATE cowork_session_mcp_backend_receipts SET state='pending', acknowledged_at=NULL
        WHERE session_id=$1 AND backend='hosted' AND generation=3`,
      [ids.a],
    );
    expect(await workerCheck(ids.runA!, SEARCH)).toMatchObject({
      allowed: false,
      reason: 'backend_not_acknowledged',
    });
    expect((await read(ids.a!)).backends[0]).toMatchObject({ backend: 'hosted', state: 'pending' });
    await db.su.query(
      `UPDATE cowork_session_mcp_backend_receipts SET state='applied', acknowledged_at=now()
        WHERE session_id=$1 AND backend='hosted' AND generation=3`,
      [ids.a],
    );
    expect(await workerCheck(ids.runA!, SEARCH)).toMatchObject({ allowed: true });
  });
});

describe('Cowork 07d: ending the session’s MCP configuration', () => {
  it('waits for an in-flight call, survives its disconnect and denies every later call', async () => {
    // A call is between its check and its commit (shared lock held) when the end is requested.
    const inflight = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await inflight.connect();
    expect(await workerCheck(ids.runA!, SEARCH, inflight)).toMatchObject({ allowed: true });
    let ended = false;
    const ending = alice.post(`/v1/cowork-sessions/${ids.a}/mcp-cleanup`, {}, h).then((r) => {
      ended = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(ended).toBe(false);
    // The worker disconnects mid-call; its transaction (and lock) go with it.
    await inflight.end();
    const r = await ending;
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const receipt = SessionMcpCleanupReceipt.parse(r.body);
    expect(receipt).toMatchObject({ sessionId: ids.a, state: 'ended', endedBy: ids.alice });
    // One item per backend that received configuration: the hosted generations 1–3. The harness
    // backend never received any.
    expect(
      receipt.items.map((i) => [i.backend, i.generation, i.newEffects, i.remoteConfiguration]),
    ).toEqual([
      ['hosted', 1, 'denied', 'none'],
      ['hosted', 2, 'denied', 'none'],
      ['hosted', 3, 'denied', 'none'],
    ]);
    expect(receipt.items.every((i) => i.fencedAt !== null && i.agentId === agent)).toBe(true);
    // Reconnected: the old generation and every handle of it are unusable.
    expect(await workerCheck(ids.runA!, SEARCH)).toMatchObject({
      allowed: false,
      reason: 'session_ended',
    });
    // A replay returns the first end; the selection cannot change; the composer offers no MCP tool.
    const replay = await alice.post(`/v1/cowork-sessions/${ids.a}/mcp-cleanup`, {}, h).expect(200);
    expect(SessionMcpCleanupReceipt.parse(replay.body).endedAt).toBe(receipt.endedAt);
    const v = await read(ids.a!);
    expect(v.ended).toMatchObject({ endedBy: ids.alice });
    expect(v.canEdit).toBe(false);
    expect(v.effectiveTools).toEqual([]);
    expect(new Set(Object.values(exclusions(v)))).toEqual(new Set(['session_ended']));
    const change = await put(v, 'explicit', []);
    expect(change.status).toBe(409);
    expect(change.body.code).toBe('session_mcp_selection_ended');
    const task = await readyTask('After the end');
    expect((await preview(ids.a!, task)).effect.effectiveTools).toEqual(['task_details']);
    // The sibling session is not ended.
    expect(
      SessionMcpCleanupReceipt.parse(
        (await alice.get(`/v1/cowork-sessions/${ids.b}/mcp-cleanup`, h).expect(200)).body,
      ).state,
    ).toBe('open');
    const audit = await q<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id=$1 AND action LIKE 'cowork_session.mcp%'
        ORDER BY created_at`,
      [ids.a],
    );
    expect(audit.map((x) => x.action)).toEqual([
      'cowork_session.mcp_selection_changed',
      'cowork_session.mcp_selection_changed',
      'cowork_session.mcp_selection_changed',
      'cowork_session.mcp_ended',
    ]);
  });
});
