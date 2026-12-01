import { githubTransport } from '../support/github-transport.js';
import { temporalRpc } from '../support/temporal-rpc.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileWriteSearchPage, InvitationCreated, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0157: the Files written finder. One row per run and recorded write path, from successful
 * workspace_write / workspace_edit events only, ranked exact path → exact basename → literal
 * suffix, kept to a project or repository before ranking and the keyset, with a cursor bound to
 * reader, scope and text. Rows are arranged as stored (superuser); every read is a real
 * Keycloak user under RLS.
 */
let githubCalls = 0;
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};
const P = 'src/billing/rounding.ts';

const h = () => ({ 'X-Tenant-Id': tenant });
const sha = (b: string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const url = (o: Record<string, string | number>) =>
  `/v1/tenants/${tenant}/file-search?${new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)]))}`;
const find = async (o: Record<string, string | number>, c: ApiClient = alice) => {
  const [result, original] = await Promise.all(
    [migrated.get(c)!, c].map((api) => api.get(url(o), h()).expect(200)),
  );
  expect(result.body).toEqual(original.body);
  expect(result.headers.etag).toBe(original.headers.etag);
  return FileWriteSearchPage.parse(result.body);
};
const rowsOf = (page: FileWriteSearchPage) => page.items.map((i) => [i.runId, i.path, i.match]);

async function run(
  task: string,
  project: string,
  state: 'failed' | 'succeeded',
  minutesAgo: number,
): Promise<string> {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{workspace_read,workspace_write,workspace_edit}',$8,
               $9,$11,now() - make_interval(mins => $10 + 2),now() - make_interval(mins => $10 + 1),now() - make_interval(mins => $10))
       RETURNING id`,
      [
        tenant,
        p.company,
        project,
        task,
        ids.agent,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
        state,
        minutesAgo,
        state === 'succeeded' ? 'completed_unverified' : 'failed',
      ],
    )
  ).rows[0]!.id;
}
/** An event recorded `minutesAgo` minutes ago (the finder orders ties by the write's time). */
async function event(runId: string, seq: number, type: string, payload: unknown, minutesAgo = 0) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() - make_interval(mins => $7))`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload), minutesAgo],
  );
}
async function write(
  runId: string,
  seq: number,
  path: string,
  content: string,
  minutesAgo: number,
  tool = 'workspace_write',
) {
  const bytes = Buffer.from(content, 'utf8');
  const art = (
    await db.su.query<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, sha(content), bytes.length, bytes, runId],
    )
  ).rows[0]!.id;
  await event(
    runId,
    seq,
    'TOOL_SUCCEEDED',
    { tool, path, artifactId: art, sha256: sha(content) },
    minutesAgo,
  );
  return art;
}
async function repo(name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6) RETURNING id`,
      [tenant, p.company, p.commerceApp, name, `file:///srv/git/acme/${name}`, ids.alice],
    )
  ).rows[0]!.id;
}
async function task(title: string, project: string, repositoryId?: string) {
  const id = Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title }, h()).expect(201)).body,
  ).id;
  if (repositoryId)
    await db.su.query(`UPDATE tasks SET repository_id = $1 WHERE tenant_id = $2 AND id = $3`, [
      repositoryId,
      tenant,
      id,
    ]);
  return id;
}

let deniedTemporal: Awaited<ReturnType<typeof temporalRpc>> | undefined;
const workflowCalls: string[] = [];

let deniedGitHub: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  deniedGitHub = await githubTransport((_, response) => {
    githubCalls++;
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
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'file-search');
  bobTenant = await createTenant(bob, 'file-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  await seedPortfolio(bob, bobTenant, 'other');
  ids.agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  ids.shop = await repo('shop');
  ids.billing = await repo('billing');
  const shopTask = await task('Round invoice totals', p.commerceProject, ids.shop);
  const billingTask = await task('Round ledger lines', p.commerceProject, ids.billing);
  const plainTask = await task('Old rounding fix', p.analyticsProject);

  // "failed": no pull request; the path written, a refused edit, many events, then an edit
  // past the first inspector page; a read and a search of the path, and a file whose content
  // (not path) names it.
  runs.failed = await run(shopTask, p.commerceProject, 'failed', 10);
  await write(runs.failed, 0, P, 'export const r = 1;\n', 30);
  await event(runs.failed, 1, 'TOOL_FAILED', { tool: 'workspace_edit', path: P }, 29);
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'TOOL_SUCCEEDED', jsonb_build_object('tool','workspace_read','path','x/' || $4::text)
       FROM generate_series(2, 599) g`,
    [tenant, p.company, runs.failed, P],
  );
  await write(runs.failed, 600, P, 'export const r = 2;\n', 20, 'workspace_edit');
  await event(
    runs.failed,
    601,
    'TOOL_SUCCEEDED',
    {
      tool: 'workspace_search',
      path: 'src',
      query: 'needle-literal.ts',
      preview: 'needle-preview.ts',
    },
    19,
  );
  await write(runs.failed, 602, 'notes.md', 'see body-only-marker.ts and rounding.ts\n', 18);
  await event(runs.failed, 603, 'RUN_FAILED', { reason: 'tests failed' }, 17);

  // "billing": the same basename in the other repository, succeeded.
  runs.billing = await run(billingTask, p.commerceProject, 'succeeded', 5);
  await write(runs.billing, 0, 'lib/rounding.ts', 'x\n', 5);

  // "historical": a pre-Round-22 run whose write event recorded only the tool and path; the
  // task has no repository.
  runs.historical = await run(plainTask, p.analyticsProject, 'failed', 600);
  await event(runs.historical, 0, 'TOOL_SUCCEEDED', { tool: 'workspace_write', path: P }, 600);

  // "suffix": a suffix match, and LIKE metacharacters in a path.
  runs.suffix = await run(plainTask, p.analyticsProject, 'failed', 3);
  await write(runs.suffix, 0, 'src/old-rounding.ts', 'x\n', 3);
  await write(runs.suffix, 1, 'tmp/a%b_c.ts', 'x\n', 3);
  await write(runs.suffix, 2, 'tmp/axbyc.ts', 'x\n', 3);

  // "refused": only refused writes.
  runs.refused = await run(plainTask, p.analyticsProject, 'failed', 2);
  await event(runs.refused, 0, 'TOOL_FAILED', {
    tool: 'workspace_write',
    path: 'refused/rounding.ts',
  });
  await event(runs.refused, 1, 'TOOL_REJECTED', {
    tool: 'workspace_write',
    path: 'refused/rounding.ts',
  });
}, 180_000);

afterAll(async () => {
  await deniedGitHub?.close();
  await deniedTemporal?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('files written finder (ADR-0157)', () => {
  it('ranks exact path, then exact basename, then suffix; one row per run and path', async () => {
    const page = await find({ q: 'rounding.ts' });
    expect(rowsOf(page)).toEqual([
      // basename tier, newest latest write first
      [runs.billing, 'lib/rounding.ts', 'basename'],
      [runs.failed, P, 'basename'],
      [runs.historical, P, 'basename'],
      // suffix tier
      [runs.suffix, 'src/old-rounding.ts', 'suffix'],
    ]);
    const exact = await find({ q: P });
    expect(rowsOf(exact)).toEqual([
      [runs.failed, P, 'path'],
      [runs.historical, P, 'path'],
    ]);
    const failed = exact.items[0]!;
    expect(failed).toMatchObject({
      taskTitle: 'Round invoice totals',
      projectId: p.commerceProject,
      repository: { id: ids.shop, name: 'acme/shop' },
      state: 'failed',
      outcome: 'failed',
      writes: 2,
      // The latest write is the 601st event: on the second inspector page.
      latest: {
        seq: 600,
        tool: 'workspace_edit',
        place: { seq: 600, position: 601, pageAfter: 499 },
      },
    });
    expect(exact.items[1]).toMatchObject({
      repository: null,
      writes: 1,
      latest: { seq: 0, tool: 'workspace_write', place: { position: 1, pageAfter: -1 } },
    });
    expect(page.items[0]).toMatchObject({
      repository: { id: ids.billing, name: 'acme/billing' },
      state: 'succeeded',
      outcome: 'completed_unverified',
    });
    // A path segment suffix is a suffix match, not a basename.
    expect(rowsOf(await find({ q: 'billing/rounding.ts' }))).toEqual([
      [runs.failed, P, 'suffix'],
      [runs.historical, P, 'suffix'],
    ]);
  });

  it('keeps to one repository or project before ranking', async () => {
    expect(rowsOf(await find({ q: 'rounding.ts', repositoryId: ids.billing! }))).toEqual([
      [runs.billing, 'lib/rounding.ts', 'basename'],
    ]);
    expect(rowsOf(await find({ q: 'rounding.ts', repositoryId: ids.shop! }))).toEqual([
      [runs.failed, P, 'basename'],
    ]);
    expect(rowsOf(await find({ q: 'rounding.ts', projectId: p.analyticsProject }))).toEqual([
      [runs.historical, P, 'basename'],
      [runs.suffix, 'src/old-rounding.ts', 'suffix'],
    ]);
  });

  it('matches % and _ literally, and never bodies, refused writes, reads or search literals', async () => {
    expect(rowsOf(await find({ q: '%b_c.ts' }))).toEqual([[runs.suffix, 'tmp/a%b_c.ts', 'suffix']]);
    expect((await find({ q: '_c.ts' })).items.map((i) => i.path)).toEqual(['tmp/a%b_c.ts']);
    for (const q of [
      'body-only-marker.ts',
      'refused/rounding.ts',
      'x/src/billing/rounding.ts',
      'needle-literal.ts',
      'needle-preview.ts',
      'src',
    ])
      expect((await find({ q })).items).toEqual([]);
    expect(rowsOf(await find({ q: 'notes.md' }))).toEqual([[runs.failed, 'notes.md', 'path']]);
  });

  it('pages with a cursor bound to reader, scope and text', async () => {
    const all: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const page: FileWriteSearchPage = await find({
        q: 'rounding.ts',
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      all.push(...page.items.map((i) => `${i.runId}:${i.path}`));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(all).toEqual(
      rowsOf(await find({ q: 'rounding.ts' })).map(([r, path]) => `${r}:${path}`),
    );
    expect(first).not.toBeNull();
    const c = first ?? '';
    // Another scope, text or reader cannot continue it.
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', cursor: c, repositoryId: ids.shop! }), h())
      .expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', cursor: c, projectId: p.commerceProject }), h())
      .expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'ounding.ts', cursor: c }), h())
      .expect(400);
    await migrated
      .get(carol)!
      .get(url({ q: 'rounding.ts', cursor: c }), h())
      .expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', cursor: `${c}x` }), h())
      .expect(400);
  });

  it('validates input and refuses scopes the reader cannot see', async () => {
    await migrated
      .get(alice)!
      .get(url({ q: 'r' }), h())
      .expect(400);
    await migrated.get(alice)!.get(`/v1/tenants/${tenant}/file-search`, h()).expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', projectId: p.commerceProject, repositoryId: ids.shop! }), h())
      .expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', kind: 'run' }), h())
      .expect(400);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', projectId: randomUUID() }), h())
      .expect(404);
    await migrated
      .get(alice)!
      .get(url({ q: 'rounding.ts', repositoryId: randomUUID() }), h())
      .expect(404);
  });

  it('an auditor finds runs; another tenant sees nothing of this one', async () => {
    expect((await find({ q: P }, carol)).items).toHaveLength(2);
    const other = FileWriteSearchPage.parse(
      (
        await migrated
          .get(bob)!
          .get(`/v1/tenants/${bobTenant}/file-search?q=rounding.ts`, { 'X-Tenant-Id': bobTenant })
          .expect(200)
      ).body,
    );
    expect(other.items).toEqual([]);
    // Bob cannot scope his search to this tenant's repository.
    await migrated
      .get(bob)!
      .get(`/v1/tenants/${bobTenant}/file-search?q=rounding.ts&repositoryId=${ids.shop}`, {
        'X-Tenant-Id': bobTenant,
      })
      .expect(404);
    const r = await migrated.get(bob)!.get(`/v1/tenants/${tenant}/file-search?q=rounding.ts`, h());
    expect([403, 404]).toContain(r.status);
    expect(r.body.items).toBeUndefined();
  });

  it('searching makes no worker or provider call', async () => {
    const beforeCalls = [...workflowCalls];
    const providerCalls = githubCalls;
    await find({ q: 'rounding.ts' });
    expect(workflowCalls).toEqual(beforeCalls);
    expect(githubCalls).toBe(providerCalls);
  });
});
