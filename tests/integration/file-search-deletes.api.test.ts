import { githubTransport } from '../support/github-transport.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileWriteSearchPage, RunEventList, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0173: deletions in the Files written finder. A run's successful operations on a path
 * (write, edit, delete) are folded by event sequence to the latest before the `last` filter:
 * delete-only and write-then-delete are absent, delete-then-recreate is present, a refused delete
 * changes nothing. Repository scope, literal suffix matching and the keyset (with tied times)
 * hold; every row opens its latest operation's event; the filter is in the cursor scope. Rows
 * are arranged as stored (superuser); every read is a real Keycloak user under RLS.
 */
let githubCalls = 0;
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();

let alice: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};
const M = 'src/legacy/module.ts';
/** One instant shared by several latest operations (the keyset's tie-breaks are exercised). */
const TIED = new Date(Date.now() - 5 * 60_000).toISOString();
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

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
const rowsOf = (page: FileWriteSearchPage) =>
  page.items.map((i) => [i.runId, i.path, i.latest.tool, i.latest.seq]);

async function run(task: string, minutesAgo: number): Promise<string> {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
             '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{workspace_read,workspace_write,workspace_edit,workspace_delete}',$8,
             'succeeded','completed_unverified',now() - make_interval(mins => $9 + 2),now() - make_interval(mins => $9 + 1),now() - make_interval(mins => $9))
     RETURNING id`,
    [
      tenant,
      p.company,
      p.commerceProject,
      task,
      ids.agent,
      `sha256:${'a'.repeat(64)}`,
      `wf-${randomUUID()}`,
      ids.alice,
      minutesAgo,
    ],
  );
  const id = r.rows[0]?.id;
  if (!id) throw new Error('run not inserted');
  return id;
}
async function event(runId: string, seq: number, type: string, payload: unknown, when: string) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload), when],
  );
}
async function write(
  runId: string,
  seq: number,
  path: string,
  when: string,
  tool = 'workspace_write',
) {
  const content = `export const v = ${seq};\n`;
  const bytes = Buffer.from(content, 'utf8');
  const art = (
    await db.su.query<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, sha(content), bytes.length, bytes, runId],
    )
  ).rows[0]?.id;
  await event(
    runId,
    seq,
    'TOOL_SUCCEEDED',
    { tool, path, artifactId: art, sha256: sha(content) },
    when,
  );
}
/** A committed deletion as the worker records it (ADR-0164): the path, no artifact. */
const del = (runId: string, seq: number, path: string, when: string) =>
  event(
    runId,
    seq,
    'TOOL_SUCCEEDED',
    { tool: 'workspace_delete', path, deleted: true, previous: sha('x') },
    when,
  );
async function repo(name: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
     VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6) RETURNING id`,
    [tenant, p.company, p.commerceApp, name, `file:///srv/git/acme/${name}`, ids.alice],
  );
  return r.rows[0]?.id ?? '';
}
async function task(title: string, repositoryId: string) {
  const id = Task.parse(
    (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title }, h()).expect(201)).body,
  ).id;
  await db.su.query(`UPDATE tasks SET repository_id = $1 WHERE tenant_id = $2 AND id = $3`, [
    repositoryId,
    tenant,
    id,
  ]);
  return id;
}

let deniedGitHub: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  deniedGitHub = await githubTransport((_, response) => {
    githubCalls++;
    response.writeHead(503).end();
  });
  const env = { ...deniedGitHub.env };
  native = await startNative(db.runtimeUrl, env);
  api = await startRustApi(db, { env });
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'file-search-deletes');
  bobTenant = await createTenant(bob, 'file-search-deletes-other');
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  ids.agent =
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
        [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
      )
    ).rows[0]?.id ?? '';
  ids.shop = await repo('shop');
  ids.billing = await repo('billing');
  const shopTask = await task('Remove the legacy module', ids.shop);
  const billingTask = await task('Retire billing legacy', ids.billing);

  // delete-only: the run removed a file it never wrote (an inherited one).
  runs.deleteOnly = await run(shopTask, 5);
  await del(runs.deleteOnly, 0, M, TIED);
  // edit then delete, the delete past the first inspector page.
  runs.editThenDelete = await run(shopTask, 5);
  await write(runs.editThenDelete, 0, M, at(30));
  await write(runs.editThenDelete, 1, M, at(29), 'workspace_edit');
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
     SELECT $1, $2, $3, g, 'TOOL_SUCCEEDED', jsonb_build_object('tool','workspace_read','path',$4::text), $5::timestamptz
       FROM generate_series(2, 599) g`,
    [tenant, p.company, runs.editThenDelete, M, at(20)],
  );
  await del(runs.editThenDelete, 600, M, TIED);
  // delete then recreate: present, its latest operation the recreating write.
  runs.recreate = await run(shopTask, 4);
  await write(runs.recreate, 0, M, at(12));
  await del(runs.recreate, 1, M, at(11));
  await write(runs.recreate, 2, M, at(10));
  // a refused delete changes nothing: still present at its write.
  runs.refused = await run(shopTask, 3);
  await write(runs.refused, 0, M, at(9));
  await event(
    runs.refused,
    1,
    'TOOL_FAILED',
    { tool: 'workspace_delete', path: M, error: 'revision mismatch' },
    at(8),
  );
  // the same relative path in the other repository, written then deleted.
  runs.billing = await run(billingTask, 2);
  await write(runs.billing, 0, M, at(7));
  await del(runs.billing, 1, M, TIED);
  // a pre-deletion run: one write only (an old unfiltered query keeps it).
  runs.writeOnly = await run(shopTask, 60);
  await write(runs.writeOnly, 0, M, at(60));
  // only refused deletes of another path: never a match.
  runs.refusedOnly = await run(shopTask, 1);
  await event(
    runs.refusedOnly,
    0,
    'TOOL_FAILED',
    { tool: 'workspace_delete', path: 'src/never/deleted.ts' },
    at(1),
  );
}, 180_000);

afterAll(async () => {
  await deniedGitHub?.close();
  expect(githubCalls).toBe(0);
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('deletions in the files finder (ADR-0173)', () => {
  it('folds each run and path to its latest successful operation', async () => {
    const page = await find({ q: M });
    const byRun = new Map(page.items.map((i) => [i.runId, i]));
    expect(page.items).toHaveLength(6);
    expect(byRun.get(runs.deleteOnly ?? '')).toMatchObject({
      writes: 0,
      deletes: 1,
      present: false,
      latest: { seq: 0, tool: 'workspace_delete' },
    });
    expect(byRun.get(runs.editThenDelete ?? '')).toMatchObject({
      writes: 2,
      deletes: 1,
      present: false,
      latest: {
        seq: 600,
        tool: 'workspace_delete',
        recordedAt: TIED,
        place: { seq: 600, position: 601, pageAfter: 499 },
      },
    });
    expect(byRun.get(runs.recreate ?? '')).toMatchObject({
      writes: 2,
      deletes: 1,
      present: true,
      latest: { seq: 2, tool: 'workspace_write' },
    });
    expect(byRun.get(runs.refused ?? '')).toMatchObject({
      writes: 1,
      deletes: 0,
      present: true,
      latest: { seq: 0, tool: 'workspace_write' },
    });
    expect(byRun.get(runs.billing ?? '')).toMatchObject({
      repository: { id: ids.billing, name: 'acme/billing' },
      present: false,
      latest: { seq: 1, tool: 'workspace_delete' },
    });
    // An old unfiltered query keeps its write-only match as before.
    expect(byRun.get(runs.writeOnly ?? '')).toMatchObject({
      writes: 1,
      deletes: 0,
      present: true,
      match: 'path',
      latest: { seq: 0, tool: 'workspace_write' },
    });
    // A refused delete is not an operation.
    expect((await find({ q: 'src/never/deleted.ts' })).items).toEqual([]);
  });

  it('"Deleted last" keeps the runs that left the path absent; "written" the others', async () => {
    const deleted = await find({ q: M, last: 'deleted' });
    // Tied at one instant: newest first, then run id descending.
    const tied = [runs.deleteOnly, runs.editThenDelete, runs.billing].sort().reverse();
    expect(deleted.items.map((i) => i.runId)).toEqual(tied);
    for (const i of deleted.items)
      expect(i).toMatchObject({ present: false, latest: { tool: 'workspace_delete' } });
    expect(rowsOf(await find({ q: M, last: 'written' }))).toEqual([
      [runs.refused, M, 'workspace_write', 0],
      [runs.recreate, M, 'workspace_write', 2],
      [runs.writeOnly, M, 'workspace_write', 0],
    ]);
    // Basename and suffix matching are unchanged and literal.
    expect((await find({ q: 'module.ts', last: 'deleted' })).items.map((i) => i.match)).toEqual([
      'basename',
      'basename',
      'basename',
    ]);
    expect((await find({ q: 'legacy/module.ts', last: 'deleted' })).items).toHaveLength(3);
    expect((await find({ q: '%/module.ts', last: 'deleted' })).items).toEqual([]);
  });

  it('keeps the same relative path apart per repository', async () => {
    expect(
      (await find({ q: M, last: 'deleted', repositoryId: ids.billing ?? '' })).items.map(
        (i) => i.runId,
      ),
    ).toEqual([runs.billing]);
    expect(
      (await find({ q: M, last: 'deleted', repositoryId: ids.shop ?? '' })).items
        .map((i) => i.runId)
        .sort(),
    ).toEqual([runs.deleteOnly, runs.editThenDelete].sort());
    expect((await find({ q: M, last: 'written', repositoryId: ids.billing ?? '' })).items).toEqual(
      [],
    );
  });

  it('pages across tied times, and every row opens its final matching event', async () => {
    const all: FileWriteSearchPage['items'] = [];
    let cursor: string | null = null;
    do {
      const page: FileWriteSearchPage = await find({
        q: M,
        last: 'deleted',
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      all.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(all.map((i) => i.runId)).toEqual(
      (await find({ q: M, last: 'deleted' })).items.map((i) => i.runId),
    );
    for (const i of all) {
      const { place } = i.latest;
      const q = new URLSearchParams({ limit: '500' });
      if (place.pageAfter >= 0) q.set('after', String(place.pageAfter));
      const events = RunEventList.parse(
        (await alice.get(`/v1/agent-runs/${i.runId}/events?${q}`, h()).expect(200)).body,
      );
      const ev = events.items.find((e) => e.seq === place.seq);
      expect(ev?.type).toBe('TOOL_SUCCEEDED');
      expect(ev?.payload).toMatchObject({ tool: 'workspace_delete', path: M });
      expect(events.position + events.items.indexOf(ev as never) + 1).toBe(place.position);
      // Nothing later in the run touched the path.
      const later = await db.su.query(
        `SELECT 1 FROM run_events WHERE run_id = $1 AND seq > $2 AND type = 'TOOL_SUCCEEDED'
            AND payload->>'path' = $3 AND payload->>'tool' IN ('workspace_write','workspace_edit','workspace_delete')`,
        [i.runId, place.seq, M],
      );
      expect(later.rowCount).toBe(0);
    }
  });

  it('binds the filter to the cursor; unfiltered cursors keep working', async () => {
    const first = (await find({ q: M, last: 'deleted', limit: 1 })).nextCursor ?? '';
    expect(first).not.toBe('');
    await alice.get(url({ q: M, last: 'deleted', limit: 1, cursor: first }), h()).expect(200);
    await alice.get(url({ q: M, last: 'written', limit: 1, cursor: first }), h()).expect(400);
    await alice.get(url({ q: M, limit: 1, cursor: first }), h()).expect(400);
    // Another tenant (its own address, or this one) cannot continue it.
    const other = await bob.get(
      `/v1/tenants/${bobTenant}/file-search?${new URLSearchParams({ q: M, last: 'deleted', cursor: first })}`,
      { 'X-Tenant-Id': bobTenant },
    );
    expect(other.status).toBe(400);
    const foreign = await bob.get(url({ q: M, last: 'deleted', cursor: first }), h());
    expect([403, 404]).toContain(foreign.status);
    const plain = (await find({ q: M, limit: 2 })).nextCursor ?? '';
    const rest = await find({ q: M, limit: 25, cursor: plain });
    expect(rest.items).toHaveLength(4);
    await alice.get(url({ q: M, last: 'deleted', cursor: plain }), h()).expect(400);
    await alice.get(url({ q: M, last: 'absent' }), h()).expect(400);
  });

  it('the suffix index covers deletes, replacing the write-only one', async () => {
    const { rows } = await db.su.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'run_events' AND indexname LIKE 'run_events_%path_suffix_idx'`,
    );
    expect(rows.map((r) => r.indexname)).toEqual(['run_events_operation_path_suffix_idx']);
    expect(rows[0]?.indexdef).toContain('workspace_delete');
  });
});
