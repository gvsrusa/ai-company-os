import { githubTransport } from '../support/github-transport.js';
import { temporalRpc } from '../support/temporal-rpc.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, RunFilesWritten, Task } from '@aicos/contracts';
import { workspaceRevision } from '../../apps/worker/src/publication.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0152: the run inspector's "Files written": one row per path from the run's successful
 * workspace_write and workspace_edit events, folded as of a sequence bound, each version linked
 * to its artifact only when that artifact is this run's own and holds exactly the recorded
 * digest. Test and publication labels only where a recorded revision is the recomputed state.
 * Runs, events and artifacts are arranged as stored rows (superuser); every read is a real
 * Keycloak user under RLS, and none reaches Temporal, a pool or GitHub.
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
const BASE = 'b'.repeat(40);
const V1 = 'export const greet = () => "hi";\n';
const V2 = 'export const greet = () => "hello";\n';
const V3 = 'export const greet = (n: string) => `héllo ${n}`;\n';

const h = () => ({ 'X-Tenant-Id': tenant });
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const files = async (run: string, q = '', c: ApiClient = alice) => {
  const path = `/v1/agent-runs/${run}/files${q}`;
  const old = await c.get(path, h()).expect(200);
  const rust = await client(native.publicUrl, c === carol ? 'carol@alpha.test' : 'alice@alpha.test')
    .get(path, h())
    .expect(200);
  expect(rust.body).toEqual(old.body);
  expect(rust.headers.etag).toEqual(old.headers.etag);
  return RunFilesWritten.parse(rust.body);
};

async function agent(t: string, company: string, by: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [t, company, `sha256:${'a'.repeat(64)}`, by],
    )
  ).rows[0]!.id;
}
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
async function filler(runId: string, from: number, to: number) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'TOOL_SUCCEEDED', '{"tool":"workspace_read","path":"src/app.ts"}'::jsonb
       FROM generate_series($4::int, $5::int) g`,
    [tenant, p.company, runId, from, to],
  );
}
/** A stored file_content artifact of `runId`; `digest` overrides the recorded sha256 column. */
async function artifact(runId: string, content: string, digest = sha(content)) {
  const bytes = Buffer.from(content, 'utf8');
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, digest, bytes.length, bytes, runId],
    )
  ).rows[0]!.id;
}
/** A successful write (or edit) as the worker records it. */
async function write(runId: string, seq: number, tool: string, path: string, content: string) {
  const id = await artifact(runId, content);
  await event(runId, seq, 'TOOL_SUCCEEDED', {
    tool,
    path,
    artifactId: id,
    sha256: sha(content),
    ...(tool === 'workspace_edit' ? { bytes: Buffer.byteLength(content) } : {}),
  });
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
  tenant = await createTenant(alice, 'run-files');
  bobTenant = await createTenant(bob, 'run-files-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  ids.agent = await agent(tenant, p.company, ids.alice);
  const task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Greet by name' }, h())
        .expect(201)
    ).body,
  ).id;

  // Run "worked": a write, an edit, a refused stale edit, ~550 events, the last edit beyond
  // event 500, a failing pre-publication report on exactly that state, then the failure.
  runs.worked = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await event(runs.worked, 0, 'WORKSPACE_PREPARED', { baseSha: BASE, branch: 'aicos/run-x' });
  ids.v1 = await write(runs.worked, 1, 'workspace_write', 'src/app.ts', V1);
  ids.v2 = await write(runs.worked, 2, 'workspace_edit', 'src/app.ts', V2);
  // A report naming a revision that is not the recorded state labels nothing.
  await event(runs.worked, 3, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: `sha256:${'0'.repeat(64)}`,
    report: { outcome: 'passed' },
  });
  await event(runs.worked, 4, 'TOOL_FAILED', {
    tool: 'workspace_edit',
    path: 'src/app.ts',
    code: 'stale_revision',
  });
  await filler(runs.worked, 5, 599);
  ids.v3 = await write(runs.worked, 600, 'workspace_edit', 'src/app.ts', V3);
  await event(runs.worked, 601, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: workspaceRevision(BASE, [{ path: 'src/app.ts', content: V3 }]),
    report: { outcome: 'failed', tests: 3, failed: 1 },
  });
  await event(runs.worked, 602, 'RUN_FAILED', { reason: 'tests failed' });

  // Run "broken": an artifact of another run, a digest mismatch, corrupt bytes, and a report
  // whose revision would match the recorded digests (but they cannot be verified).
  runs.other = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  runs.broken = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await event(runs.broken, 0, 'WORKSPACE_PREPARED', { baseSha: BASE });
  const foreignArt = await artifact(runs.other, V1);
  await event(runs.broken, 1, 'TOOL_SUCCEEDED', {
    tool: 'workspace_write',
    path: 'a.txt',
    artifactId: foreignArt,
    sha256: sha(V1),
  });
  const otherDigest = await artifact(runs.broken, V2);
  await event(runs.broken, 2, 'TOOL_SUCCEEDED', {
    tool: 'workspace_write',
    path: 'b.txt',
    artifactId: otherDigest,
    sha256: sha('something else'),
  });
  const corrupt = await artifact(runs.broken, 'tampered', sha(V3));
  await event(runs.broken, 3, 'TOOL_SUCCEEDED', {
    tool: 'workspace_edit',
    path: 'c.txt',
    artifactId: corrupt,
    sha256: sha(V3),
    bytes: Buffer.byteLength(V3),
  });
  await event(runs.broken, 4, 'TOOL_SUCCEEDED', {
    tool: 'workspace_write',
    path: 'd.txt',
    artifactId: 'not-a-uuid',
    sha256: sha(V1),
  });
  await event(runs.broken, 5, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: workspaceRevision(BASE, [
      { path: 'a.txt', content: V1 },
      { path: 'b.txt', content: 'something else' },
      { path: 'c.txt', content: V3 },
      { path: 'd.txt', content: V1 },
    ]),
    report: { outcome: 'passed' },
  });

  // Run "published": a write tested and published at the same revision.
  runs.published = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await event(runs.published, 0, 'WORKSPACE_PREPARED', { baseSha: BASE });
  await write(runs.published, 1, 'workspace_write', 'README.md', '# Hi\n');
  const rev = workspaceRevision(BASE, [{ path: 'README.md', content: '# Hi\n' }]);
  await event(runs.published, 2, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    revision: rev,
    report: { outcome: 'passed' },
  });
  await event(runs.published, 3, 'PR_OPENED', {
    number: 12,
    url: 'https://github.com/acme/shop/pull/12',
    revision: rev,
  });

  // Run "empty": events, but no write. Run "silent": no events at all.
  runs.empty = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await event(runs.empty, 0, 'RUN_QUEUED', {});
  await event(runs.empty, 1, 'RUN_FAILED', { reason: 'model unavailable' });
  runs.silent = await run(tenant, p.company, p.commerceProject, task, ids.agent);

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
  runs.foreign = await run(bobTenant, bp.company, bp.commerceProject, bTask, bAgent);
}, 180_000);

afterAll(async () => {
  await deniedGitHub?.close();
  await deniedTemporal?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('files written (ADR-0152)', () => {
  it('folds a write, two edits and a refused edit into one path with three versions', async () => {
    const f = await files(runs.worked!);
    expect(f.upTo).toBe(602);
    expect(f.truncated).toBe(false);
    expect(f.files.map((x) => x.path)).toEqual(['src/app.ts']);
    const row = f.files[0]!;
    expect(row.versionCount).toBe(3);
    expect(row.latest).toMatchObject({
      seq: 600,
      tool: 'workspace_edit',
      status: 'available',
      artifactId: ids.v3,
      sha256: sha(V3),
      bytes: Buffer.byteLength(V3),
      // Event 600 is the 600th event (sequences 0–599 precede it): on the second page.
      place: { seq: 600, position: 601, pageAfter: 499 },
      tested: { seq: 601, outcome: 'failed', place: { position: 602, pageAfter: 499 } },
      published: null,
    });
    expect(row.earlier.map((v) => [v.seq, v.tool, v.artifactId])).toEqual([
      [2, 'workspace_edit', ids.v2],
      [1, 'workspace_write', ids.v1],
    ]);
    // A report on a revision that was never the recorded state labels nothing.
    expect(row.earlier.every((v) => v.tested === null && v.published === null)).toBe(true);
    // The exact final bytes, through the artifact the row links.
    const bytes = await alice
      .get(`/v1/artifacts/${row.latest.artifactId}`, h())
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((bytes.body as Buffer).toString('utf8')).toBe(V3);
    // An earlier version opens too.
    const first = await alice.get(`/v1/artifacts/${ids.v1}`, h()).expect(200);
    expect(first.text).toBe(V1);
  });

  it('folds as of the page bound: before the last edit, two versions', async () => {
    const f = await files(runs.worked!, '?upTo=500');
    expect(f.upTo).toBe(500);
    expect(f.files[0]).toMatchObject({
      path: 'src/app.ts',
      versionCount: 2,
      latest: { seq: 2, artifactId: ids.v2, tested: null },
    });
    expect((await files(runs.worked!, '?upTo=0')).files).toEqual([]);
    await alice.get(`/v1/agent-runs/${runs.worked}/files?upTo=-1`, h()).expect(400);
    await alice.get(`/v1/agent-runs/${runs.worked}/files?upTo=x`, h()).expect(400);
    await alice.get(`/v1/agent-runs/${runs.worked}/files?after=1`, h()).expect(400);
  });

  it('keeps unavailable versions visible and links only this run’s verified artifacts', async () => {
    const f = await files(runs.broken!);
    const by = Object.fromEntries(f.files.map((x) => [x.path, x.latest]));
    expect(Object.keys(by)).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
    // Another run's artifact is not this run's: missing, never linked.
    expect(by['a.txt']).toMatchObject({ status: 'missing', artifactId: null, bytes: null });
    // The artifact holds another digest than recorded.
    expect(by['b.txt']).toMatchObject({ status: 'mismatch', artifactId: null });
    // The recorded digest matches the column but not the stored bytes; the edit's own byte
    // count is still shown.
    expect(by['c.txt']).toMatchObject({
      status: 'mismatch',
      artifactId: null,
      bytes: Buffer.byteLength(V3),
    });
    expect(by['d.txt']).toMatchObject({ status: 'missing', artifactId: null });
    // Unverifiable writes: no test label, though the report's revision matches the digests.
    expect(Object.values(by).every((v) => v.tested === null)).toBe(true);
  });

  it('labels a version tested and published when the recorded revision is its state', async () => {
    const f = await files(runs.published!);
    expect(f.files[0]!.latest).toMatchObject({
      tested: { seq: 2, outcome: 'passed' },
      published: { seq: 3, number: 12, url: 'https://github.com/acme/shop/pull/12' },
    });
  });

  it('an empty run has no files; a run without events has no bound', async () => {
    expect(await files(runs.empty!)).toEqual({
      upTo: 1,
      pageSize: 500,
      files: [],
      truncated: false,
    });
    expect((await files(runs.silent!)).upTo).toBeNull();
  });

  it('serves exact artifact bytes, cache headers and owner-only CSV downloads across implementations', async () => {
    const reader = client(native.publicUrl, 'alice@alpha.test');
    const exports = await db.su.query<{ id: string }>(
      `INSERT INTO artifacts(tenant_id,company_id,kind,content_type,sha256,size_bytes,bytes)
      VALUES($1,$2,'data_export','text/csv; charset=utf-8',$3,3,$4) RETURNING id`,
      [tenant, p.company, sha('a,b'), Buffer.from('a,b')],
    );
    const csv = exports.rows[0]!.id.toUpperCase();
    for (const id of [ids.v1!, csv]) {
      const path = `/v1/artifacts/${id}`;
      const old = await alice.get(path, h()).expect(200);
      for (const conditional of [{}, { 'If-None-Match': old.headers.etag }]) {
        const headers = { ...h(), ...conditional } as Record<string, string>;
        const incumbent = await alice.get(path, headers).expect(200);
        const rust = await reader.get(path, headers).expect(incumbent.status);
        expect(rust.text).toEqual(incumbent.text);
        for (const key of [
          'content-type',
          'content-disposition',
          'cache-control',
          'etag',
          'content-security-policy',
          'x-content-type-options',
        ])
          expect(rust.headers[key]).toEqual(incumbent.headers[key]);
      }
    }
    await client(native.publicUrl, 'carol@alpha.test').get(`/v1/artifacts/${csv}`, h()).expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/artifacts/${ids.v3}`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
  });

  it('an auditor reads it; another tenant’s run is not found; a non-member is refused', async () => {
    const reader = client(native.publicUrl, 'alice@alpha.test');
    const outsider = client(native.publicUrl, 'bob@beta.test');
    expect((await files(runs.worked!, '', carol)).files[0]!.versionCount).toBe(3);
    await reader.get(`/v1/agent-runs/${runs.foreign}/files`, h()).expect(404);
    await outsider
      .get(`/v1/agent-runs/${runs.worked}/files`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    const r = await outsider.get(`/v1/agent-runs/${runs.worked}/files`, h());
    expect([403, 404]).toContain(r.status);
    expect(r.body.files).toBeUndefined();
    await reader.get(`/v1/agent-runs/${randomUUID()}/files`, h()).expect(404);
    // Another tenant cannot open this run's artifact either.
    await bob.get(`/v1/artifacts/${ids.v3}`, { 'X-Tenant-Id': bobTenant }).expect(404);
  });

  it('opening the view makes no worker, pool or GitHub call', async () => {
    const beforeCalls = [...workflowCalls];
    const jobs = async () =>
      Number((await db.su.query<{ n: string }>('SELECT count(*) AS n FROM pool_jobs')).rows[0]!.n);
    const before = { jobs: await jobs(), github: githubBuilt };
    for (const [k, r] of Object.entries(runs)) {
      if (k === 'foreign') continue;
      const res = await alice.get(`/v1/agent-runs/${r}/files`, h());
      expect([200]).toContain(res.status);
    }
    expect(workflowCalls).toEqual(beforeCalls);
    expect(githubBuilt).toBe(before.github);
    expect(await jobs()).toBe(before.jobs);
  });
});
