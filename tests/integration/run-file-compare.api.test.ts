import { githubTransport } from '../support/github-transport.js';
import { temporalRpc } from '../support/temporal-rpc.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  RUN_FILE_DIFF_SIDE_BYTES_MAX,
  RunFileComparison,
  Task,
} from '@aicos/contracts';
import { workspaceRevision } from '../../apps/worker/src/publication.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0157: "Compare with previous write" in the run inspector. One committed write of a path is
 * resolved by tenant, run, path, sequence and the inspector bound, together with the path's
 * previous committed write, each with its verification outcome; their verified bytes are diffed
 * with bounded work and output. Rows are arranged as stored (superuser); every read is a real
 * Keycloak user under RLS and none reaches Temporal, a pool or GitHub.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let githubBuilt = 0;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};
const BASE = 'c'.repeat(40);
const P = 'src/billing/rounding.ts';
const V1 = 'export const round = (n: number) => Math.round(n);\nexport const unit = 1;\n';
const V2 =
  'export const round = (n: number) => Math.round(n * 100) / 100;\nexport const unit = 1;\n';
const V4 = '<script>alert("x")</script>\n<img src=x onerror=alert(1)>\nexport const unit = 1;\n';

const h = () => ({ 'X-Tenant-Id': tenant });
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const qs = (o: Record<string, string | number>) =>
  `?${new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]))}`;
const compare = async (run: string, q: Record<string, string | number>, c: ApiClient = alice) => {
  const path = `/v1/agent-runs/${run}/files/compare${qs(q)}`;
  const old = await c.get(path, h()).expect(200);
  const rust = await client(native.publicUrl, c === carol ? 'carol@alpha.test' : 'alice@alpha.test')
    .get(path, h())
    .expect(200);
  expect(rust.body).toEqual(old.body);
  expect(rust.headers.etag).toEqual(old.headers.etag);
  return RunFileComparison.parse(rust.body);
};

async function run(t: string, company: string, project: string, task: string, agentId: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{workspace_read,workspace_write,workspace_edit}',$8,
               'failed','failed',now() - interval '3 minutes',now() - interval '2 minutes',now())
       RETURNING id`,
      [
        t,
        company,
        project,
        task,
        agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
}
async function event(runId: string, seq: number, type: string, payload: unknown) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
  );
}
async function artifact(runId: string, content: string | Buffer, digest = sha(content)) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, digest, bytes.length, bytes, runId],
    )
  ).rows[0]!.id;
}
async function write(
  runId: string,
  seq: number,
  tool: string,
  path: string,
  content: string | Buffer,
) {
  const id = await artifact(runId, content);
  await event(runId, seq, 'TOOL_SUCCEEDED', { tool, path, artifactId: id, sha256: sha(content) });
  return id;
}

let deniedTemporal: Awaited<ReturnType<typeof temporalRpc>> | undefined;
const workflowCalls: string[] = [];

let deniedGitHub: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  deniedGitHub = await githubTransport((_, response) => {
    githubBuilt++;
    response.writeHead(503).end();
  });
  deniedTemporal = await temporalRpc((method) => {
    workflowCalls.push(method);
    return { code: 12 };
  });
  const env = { ...deniedGitHub.env, TEMPORAL_ADDRESS: deniedTemporal.address };
  native = await startNative(db.runtimeUrl, env);
  api = await startRustApi(db, { env });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'run-compare');
  bobTenant = await createTenant(bob, 'run-compare-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  ids.agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  const task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Round to cents' }, h())
        .expect(201)
    ).body,
  ).id;

  // Run "repair" (failed, no pull request): a write, a failing test on exactly that state, a
  // refused edit, the repair edit, a passing test on that state, an edit to identical bytes,
  // another path, then an HTML-like edit appended after the inspector's bound (7).
  runs.repair = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await event(runs.repair, 0, 'WORKSPACE_PREPARED', { baseSha: BASE });
  ids.v1 = await write(runs.repair, 1, 'workspace_write', P, V1);
  await event(runs.repair, 2, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: workspaceRevision(BASE, [{ path: P, content: V1 }]),
    report: { outcome: 'failed', tests: 2, failed: 1 },
  });
  await event(runs.repair, 3, 'TOOL_FAILED', { tool: 'workspace_edit', path: P, code: 'no_match' });
  ids.v2 = await write(runs.repair, 4, 'workspace_edit', P, V2);
  await event(runs.repair, 5, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: workspaceRevision(BASE, [{ path: P, content: V2 }]),
    report: { outcome: 'passed', tests: 2, failed: 0 },
  });
  ids.v3 = await write(runs.repair, 6, 'workspace_edit', P, V2);
  ids.q = await write(runs.repair, 7, 'workspace_write', 'docs/notes.md', 'notes\n');
  ids.v4 = await write(runs.repair, 8, 'workspace_edit', P, V4);
  await event(runs.repair, 9, 'RUN_FAILED', { reason: 'max steps' });

  // Run "other": the same path at a sequence the repair run never recorded.
  runs.other = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await write(runs.other, 20, 'workspace_write', P, V1);
  await write(runs.other, 21, 'workspace_edit', P, V2);

  // Run "broken": a missing (another run's) artifact, a corrupt one, binary and oversized ones.
  runs.broken = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  const foreign = await artifact(runs.other, V1);
  await event(runs.broken, 1, 'TOOL_SUCCEEDED', {
    tool: 'workspace_write',
    path: 'a.ts',
    artifactId: foreign,
    sha256: sha(V1),
  });
  await write(runs.broken, 2, 'workspace_edit', 'a.ts', V2);
  await write(runs.broken, 3, 'workspace_write', 'b.ts', V1);
  const corrupt = await artifact(runs.broken, 'tampered', sha(V2));
  await event(runs.broken, 4, 'TOOL_SUCCEEDED', {
    tool: 'workspace_edit',
    path: 'b.ts',
    artifactId: corrupt,
    sha256: sha(V2),
  });
  await write(runs.broken, 5, 'workspace_write', 'c.bin', Buffer.from([0x00, 0xff, 0xfe, 0x01]));
  await write(runs.broken, 6, 'workspace_write', 'c.bin', Buffer.from([0xc3, 0x28, 0x0a]));
  await write(runs.broken, 7, 'workspace_write', 'd.txt', 'small\n');
  await write(
    runs.broken,
    8,
    'workspace_write',
    'd.txt',
    'x'.repeat(RUN_FILE_DIFF_SIDE_BYTES_MAX + 1),
  );

  // Another tenant's run.
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  const bAgent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [bobTenant, bp.company, `sha256:${'a'.repeat(64)}`, ids.bob],
    )
  ).rows[0]!.id;
  const bTask = Task.parse(
    (
      await bob
        .post(
          `/v1/projects/${bp.commerceProject}/tasks`,
          { title: 'Other' },
          { 'X-Tenant-Id': bobTenant },
        )
        .expect(201)
    ).body,
  ).id;
  runs.foreign = await db.su
    .query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8)
       RETURNING id`,
      [
        bobTenant,
        bp.company,
        bp.commerceProject,
        bTask,
        bAgent,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.bob,
      ],
    )
    .then((r) => r.rows[0]!.id);
}, 180_000);

afterAll(async () => {
  await deniedGitHub?.close();
  await deniedTemporal?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('compare with previous write (ADR-0157)', () => {
  it('compares the repair edit with the write before the failed test', async () => {
    const c = await compare(runs.repair!, { path: P, seq: 4, upTo: 7 });
    expect(c).toMatchObject({
      path: P,
      upTo: 7,
      state: 'compared',
      unavailable: null,
      identical: false,
      version: 2,
      versionCount: 3,
      previous: {
        seq: 1,
        tool: 'workspace_write',
        status: 'available',
        artifactId: ids.v1,
        tested: { seq: 2, outcome: 'failed' },
      },
      current: {
        seq: 4,
        tool: 'workspace_edit',
        artifactId: ids.v2,
        tested: { seq: 5, outcome: 'passed' },
        place: { seq: 4, position: 5, pageAfter: -1 },
      },
    });
    expect(c.diff).toMatchObject({ added: 1, removed: 1, truncated: false, minimal: true });
    const lines = c.diff!.hunks.flatMap((x) => x.lines);
    expect(lines.map((l) => [l.op, l.oldLine, l.newLine])).toEqual([
      ['remove', 1, null],
      ['add', null, 1],
      ['context', 2, 2],
    ]);
    expect(lines[1]!.text).toBe('export const round = (n: number) => Math.round(n * 100) / 100;');
  });

  it('shows the first recorded write without a predecessor', async () => {
    const c = await compare(runs.repair!, { path: P, seq: 1 });
    expect(c).toMatchObject({
      state: 'first_write',
      previous: null,
      diff: null,
      identical: null,
      version: 1,
      versionCount: 4,
      current: { seq: 1, tested: { outcome: 'failed' } },
    });
    expect((await compare(runs.repair!, { path: 'docs/notes.md', seq: 7 })).state).toBe(
      'first_write',
    );
  });

  it('reports identical bytes as compared with no change', async () => {
    const c = await compare(runs.repair!, { path: P, seq: 6 });
    expect(c).toMatchObject({
      state: 'compared',
      identical: true,
      previous: { seq: 4 },
      diff: { added: 0, removed: 0, hunks: [] },
    });
  });

  it('honours the inspector bound: a write appended after it is not found', async () => {
    await alice
      .get(`/v1/agent-runs/${runs.repair}/files/compare${qs({ path: P, seq: 8, upTo: 7 })}`, h())
      .expect(404);
    // Bound before the passing test: the repair edit is not yet labelled tested.
    const c = await compare(runs.repair!, { path: P, seq: 4, upTo: 4 });
    expect(c).toMatchObject({ versionCount: 2, current: { tested: null } });
  });

  it('returns HTML-like content as plain diff text', async () => {
    const c = await compare(runs.repair!, { path: P, seq: 8 });
    expect(c).toMatchObject({ state: 'compared', previous: { seq: 6 }, upTo: 9 });
    const added = c.diff!.hunks.flatMap((x) => x.lines).filter((l) => l.op === 'add');
    expect(added.map((l) => l.text)).toEqual([
      '<script>alert("x")</script>',
      '<img src=x onerror=alert(1)>',
    ]);
  });

  it('refuses a refused edit and a sequence substituted from another path or run', async () => {
    const no = (run: string, q: Record<string, string | number>) =>
      alice.get(`/v1/agent-runs/${run}/files/compare${qs(q)}`, h()).expect(404);
    await no(runs.repair!, { path: P, seq: 3 }); // TOOL_FAILED
    await no(runs.repair!, { path: P, seq: 7 }); // another path's write
    await no(runs.repair!, { path: P, seq: 2 }); // a test report
    await no(runs.repair!, { path: P, seq: 20 }); // the other run's sequence
    await no(runs.repair!, { path: 'nope.ts', seq: 4 });
    await no(runs.other!, { path: P, seq: 4 });
    // The other run compares its own writes only.
    expect((await compare(runs.other!, { path: P, seq: 21 })).previous?.seq).toBe(20);
  });

  it('shows comparison unavailable when a side is missing, corrupt, binary or too large', async () => {
    expect(await compare(runs.broken!, { path: 'a.ts', seq: 2 })).toMatchObject({
      state: 'unavailable',
      unavailable: 'missing',
      previous: { status: 'missing', artifactId: null },
      current: { status: 'available' },
      diff: null,
    });
    expect(await compare(runs.broken!, { path: 'b.ts', seq: 4 })).toMatchObject({
      state: 'unavailable',
      unavailable: 'mismatch',
      current: { status: 'mismatch', artifactId: null },
    });
    expect(await compare(runs.broken!, { path: 'c.bin', seq: 6 })).toMatchObject({
      state: 'unavailable',
      unavailable: 'not_text',
    });
    expect(await compare(runs.broken!, { path: 'd.txt', seq: 8 })).toMatchObject({
      state: 'unavailable',
      unavailable: 'too_large',
      identical: false,
    });
  });

  it('validates the query', async () => {
    const bad = async (q: string) => {
      const path = `/v1/agent-runs/${runs.repair}/files/compare${q}`;
      const legacy = await alice.get(path, h()).expect(400);
      const rust = await client(native.publicUrl, 'alice@alpha.test').get(path, h()).expect(400);
      expect(rust.body.errors).toEqual(legacy.body.errors);
    };
    await bad('');
    await bad(`?path=${encodeURIComponent(P)}`);
    await bad(`?path=${encodeURIComponent(P)}&seq=-1`);
    await bad(`?path=${encodeURIComponent(P)}&seq=x`);
    await bad(`?path=&seq=1`);
    await bad(`?path=${encodeURIComponent(P)}&seq=1&after=2`);
  });

  it('an auditor reads it; another tenant’s run is not found; a non-member is refused', async () => {
    const reader = client(native.publicUrl, 'alice@alpha.test');
    const outsider = client(native.publicUrl, 'bob@beta.test');
    expect((await compare(runs.repair!, { path: P, seq: 4 }, carol)).state).toBe('compared');
    const q = qs({ path: P, seq: 4 });
    await reader.get(`/v1/agent-runs/${runs.foreign}/files/compare${q}`, h()).expect(404);
    await outsider
      .get(`/v1/agent-runs/${runs.repair}/files/compare${q}`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    const r = await outsider.get(`/v1/agent-runs/${runs.repair}/files/compare${q}`, h());
    expect([403, 404]).toContain(r.status);
    expect(r.body.diff).toBeUndefined();
    await reader.get(`/v1/agent-runs/${randomUUID()}/files/compare${q}`, h()).expect(404);
  });

  it('opening a comparison makes no worker, pool, provider or GitHub call', async () => {
    const beforeCalls = [...workflowCalls];
    const count = async (table: string) =>
      Number((await db.su.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
    const before = {
      jobs: await count('pool_jobs'),
      events: await count('run_events'),
      github: githubBuilt,
    };
    for (const [path, seq] of [
      [P, 4],
      [P, 6],
      [P, 8],
      [P, 1],
    ] as const)
      await compare(runs.repair!, { path, seq });
    await compare(runs.broken!, { path: 'a.ts', seq: 2 });
    expect(workflowCalls).toEqual(beforeCalls);
    expect(githubBuilt).toBe(before.github);
    expect(await count('pool_jobs')).toBe(before.jobs);
    expect(await count('run_events')).toBe(before.events);
  });
});
