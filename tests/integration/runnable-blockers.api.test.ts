import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  RunnableBlockers,
  RunnableWork,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0165: "Find runnable blockers" on the company blocker view. The task blockers of the
 * blocker view (capability-request edges stay the request's) intersected with the runnable-work
 * rules and the authoritative run preview, ranked by sole-blocker count, then distinct downstream
 * tasks. A cross-project diamond counts each downstream task once; a second blocker drops a task
 * from the sole-blocker count; a top task held by a run authorization or blocked for its
 * employee gives way to the next eligible one; the bounded scan continues with its own signed
 * cursor and labels the ranking partial; reading creates nothing, and a dependency added after
 * display is still refused at start. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const t: Record<string, string> = {};
type Found = ReturnType<typeof RunnableBlockers.parse>;
const find = async (company: string, cursor?: string, who = alice) =>
  RunnableBlockers.parse(
    (
      await who
        .at(native.publicUrl)
        .get(
          `/v1/companies/${company}/runnable-blockers${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
          h,
        )
        .expect(200)
    ).body,
  );
const titles = (f: Found) => f.items.map((i) => i.task.title);

async function companyWith(slug: string) {
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:4b'],
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: Math.max(cur.maxCostMicros, 100_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
      [tenant, company, ids.alice],
    )
  ).rows[0]!.id;
  const sam = (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug: 'sam',
          name: 'Sam',
          roleTitle: 'Engineer',
          instructions: 'Change the code. /no_think',
          allowedTools: ['workspace_read', 'workspace_write'],
          modelRoutes: ['ollama:qwen3:4b'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { company, conn, sam };
}
/** A project owning an application with one verified GitHub repository on `conn`. */
async function project(company: string, conn: string, slug: string) {
  const id = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: id },
        h,
      )
      .expect(201)
  ).body.id as string;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [repo, conn],
  );
  return { id, app, repo };
}
async function task(p: { id: string; repo: string }, title: string, ready = true) {
  const id = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.id}/tasks`,
          { title, ...(ready ? { repositoryId: p.repo } : {}) },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  if (ready) await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
const waitsFor = (taskId: string, on: string) =>
  db.su.query(
    `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
     SELECT tenant_id, company_id, $1, $2, 'needs it' FROM tasks WHERE id = $1`,
    [taskId, on],
  );
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM run_dispatches WHERE tenant_id = $1) AS dispatches,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT string_agg(id || ':' || version || ':' || state, ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0];

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'runnable-blockers');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  const acme = await companyWith('acme');
  ids.company = acme.company;
  ids.sam = acme.sam;
  const shop = await project(acme.company, acme.conn, 'shop');
  const data = await project(acme.company, acme.conn, 'data');
  ids.shopApp = shop.app;
  ids.dataApp = data.app;
  ids.shop = shop.id;
  ids.data = data.id;
  // The cross-project diamond: A (shop) holds B (data) and C (shop); B and C both hold D (data).
  t.A = await task(shop, 'A: agree the order schema');
  t.B = await task(data, 'B: export orders', false);
  t.C = await task(shop, 'C: order page', false);
  t.D = await task(data, 'D: revenue report', false);
  await waitsFor(t.B, t.A);
  await waitsFor(t.C, t.A);
  await waitsFor(t.D, t.B);
  await waitsFor(t.D, t.C);
  // G holds H and I alone: as many sole-blocked tasks as A, less downstream work.
  t.G = await task(data, 'G: ingest events');
  t.H = await task(shop, 'H: event list', false);
  t.I = await task(data, 'I: event chart', false);
  await waitsFor(t.H, t.G);
  await waitsFor(t.I, t.G);
  // E holds F, but F also waits on X: E is not F's only blocker.
  t.E = await task(shop, 'E: currency table');
  t.X = await task(data, 'X: legal sign-off', false);
  t.F = await task(shop, 'F: multi-currency checkout', false);
  await waitsFor(t.F, t.E);
  await waitsFor(t.F, t.X);
  // P is ready, but Q waits on it through an open capability request: the request's edge.
  t.P = await task(data, 'P: provider feed');
  t.Q = await task(shop, 'Q: consume the feed', false);
  await waitsFor(t.Q, t.P);
  ids.request = (
    await db.su.query<{ id: string }>(
      `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id, provider_application_id, provider_project_id, title, requested_outcome, acceptance_criteria, gap_evidence, target_environment, data_classification, priority, requested_by, state, provider_task_id)
       VALUES ($1,$2,$3,$4,$5,$6,'Order feed','outcome','["x"]','gap','staging','internal',3,$7,'provider_in_progress',$8) RETURNING id`,
      [tenant, ids.company, shop.id, shop.app, data.app, data.id, ids.alice, t.P],
    )
  ).rows[0]!.id;
  await db.su.query(
    `INSERT INTO capability_request_links (tenant_id, company_id, request_id, blocked_task_id) VALUES ($1,$2,$3,$4)`,
    [tenant, ids.company, ids.request, t.Q],
  );
  // A local git repository on the shop application (for an ineligible start below).
  ids.local = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by, verification_status, observed_at)
       VALUES ($1,$2,$3,'local_git','acme','shop-local','local_git','file:///srv/git/acme/shop-local',$4,'verified',now()) RETURNING id`,
      [tenant, ids.company, shop.app, ids.alice],
    )
  ).rows[0]!.id;

  // "wide": seven ready blockers, more than one page of the bounded scan.
  const wide = await companyWith('wide');
  ids.wide = wide.company;
  const w = await project(wide.company, wide.conn, 'wide');
  for (let i = 1; i <= 7; i += 1) {
    const b = await task(w, `Blocker ${i}`);
    for (let k = 0; k < 8 - i; k += 1) await waitsFor(await task(w, `Waits ${i}.${k}`, false), b);
  }
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('ranked runnable blockers (ADR-0165)', () => {
  it('ranks by sole-blocker count, then downstream; the diamond counts each task once', async () => {
    const before = await sideEffects();
    const f = await find(ids.company!);
    expect(titles(f)).toEqual([
      'A: agree the order schema',
      'G: ingest events',
      'E: currency table',
    ]);
    const [a, g, e] = f.items;
    expect(a).toMatchObject({
      task: { id: t.A },
      agent: { id: ids.sam, name: 'Sam' },
      projectId: ids.shop,
      projectName: 'shop',
      soleBlockerTasks: 2,
      directTasks: 2,
      downstreamTasks: 3,
      partial: false,
      startPermitted: true,
      startLabel: "Open Sam's run preview",
    });
    expect(a?.soleBlocker.map((x) => x.id).sort()).toEqual([t.B, t.C].sort());
    expect(g).toMatchObject({ soleBlockerTasks: 2, downstreamTasks: 2 });
    // F also waits on X: E is not its only blocker.
    expect(e).toMatchObject({ soleBlockerTasks: 0, soleBlocker: [], downstreamTasks: 1 });
    // P is ready and changes code, but Q's edge belongs to the open capability request.
    expect(f.items.map((i) => i.task.id)).not.toContain(t.P);
    expect(f).toMatchObject({
      closest: null,
      emptyReason: null,
      blockingTasks: 6,
      readyCodingBlockers: 3,
      authorized: [],
      partial: false,
      graphPartial: false,
      scan: { complete: true, cursor: null, candidates: 3, checked: 3 },
    });
    // Reading (twice) creates no run, dispatch, authorization or reservation.
    await find(ids.company!);
    expect(await sideEffects()).toEqual(before);
  });

  it('an active run authorization on the top task: the next eligible task is offered', async () => {
    await db.su.query(
      `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
       SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
      [t.A, ids.sam, ids.alice],
    );
    const f = await find(ids.company!);
    expect(titles(f)).toEqual(['G: ingest events', 'E: currency table']);
    expect(f.authorized).toEqual([{ id: t.A, title: 'A: agree the order schema' }]);
    await alice.delete(`/v1/tasks/${t.A}/run-intent`, h).expect(200);
  });

  it('the top task blocked for its employee (a local repository): the next one is offered', async () => {
    await db.su.query(`UPDATE tasks SET repository_id = $2 WHERE id = $1`, [t.A, ids.local]);
    const f = await find(ids.company!);
    expect(titles(f)).toEqual(['G: ingest events', 'E: currency table']);
    expect(f.closest).toBeNull();
    // With G and E waiting on something too, the closest blocked candidate is shown.
    const hold = await task({ id: ids.data!, repo: '' }, 'Hold', false);
    await waitsFor(t.G!, hold);
    await waitsFor(t.E!, hold);
    const none = await find(ids.company!);
    expect(none.items).toEqual([]);
    expect(none.closest).toMatchObject({
      task: { id: t.A },
      soleBlockerTasks: 2,
      blockers: [expect.objectContaining({ code: 'repository_local_only' })],
      remedy: { kind: 'prepare_task', target: { type: 'task', id: t.A, agentId: ids.sam } },
    });
    const restore = await db.su.query<{ repo: string }>(
      `SELECT r.id AS repo FROM repositories r WHERE r.application_id = $1 AND r.provider = 'github'`,
      [ids.shopApp],
    );
    await db.su.query(`UPDATE tasks SET repository_id = $2 WHERE id = $1`, [
      t.A,
      restore.rows[0]!.repo,
    ]);
    await db.su.query(`DELETE FROM task_dependencies WHERE depends_on_task_id = $1`, [hold]);
  });

  it('a dependency added after display: the ordinary start checks govern the submission', async () => {
    const f = await find(ids.company!);
    const top = f.items[0];
    expect(top?.task.id).toBe(t.A);
    const gate = await task({ id: ids.shop!, repo: '' }, 'Late sign-off', false);
    await waitsFor(t.A!, gate);
    const before = await sideEffects();
    const r = await alice
      .post(
        `/v1/tasks/${t.A}/runs`,
        { agentId: top?.agent.id, expectedRepositoryId: top?.repository.id },
        h,
      )
      .expect(409);
    expect(r.body.detail).toContain('Late sign-off');
    expect(await sideEffects()).toEqual(before);
    await db.su.query(
      `DELETE FROM task_dependencies WHERE task_id = $1 AND depends_on_task_id = $2`,
      [t.A, gate],
    );
  });

  it('the bounded scan continues with its own cursor and labels the ranking partial', async () => {
    const one = await find(ids.wide!);
    expect(titles(one)).toEqual(['Blocker 1', 'Blocker 2', 'Blocker 3', 'Blocker 4', 'Blocker 5']);
    expect(one.items.map((i) => i.soleBlockerTasks)).toEqual([7, 6, 5, 4, 3]);
    expect(one).toMatchObject({ partial: true, graphPartial: false });
    expect(one.scan).toMatchObject({ complete: false, candidates: 7, judged: 5 });
    const cursor = one.scan.cursor ?? '';
    expect(cursor).not.toBe('');
    const two = await find(ids.wide!, cursor);
    expect(titles(two)).toEqual(['Blocker 6', 'Blocker 7']);
    expect(two).toMatchObject({ partial: false, scan: { complete: true, continued: true } });
    // The cursor fits only its own scan: not another company's, not the runnable-work finder's.
    await alice
      .at(native.publicUrl)
      .get(`/v1/companies/${ids.company}/runnable-blockers?cursor=${encodeURIComponent(cursor)}`, h)
      .expect(400);
    const work = RunnableWork.parse(
      (await alice.get(`/v1/projects/${ids.shop}/runnable-work`, h).expect(200)).body,
    );
    expect(work.projectId).toBe(ids.shop);
    await alice
      .at(native.publicUrl)
      .get(
        `/v1/companies/${ids.wide}/runnable-blockers?cursor=${encodeURIComponent(`${cursor}x`)}`,
        h,
      )
      .expect(400);
    await alice
      .at(native.publicUrl)
      .get(`/v1/companies/${ids.wide}/runnable-blockers?other=1`, h)
      .expect(400);
  });

  it('negative: another tenant gets 404; an auditor reads it without a start', async () => {
    const other = await createTenant(bob, 'runnable-blockers-other');
    await bob
      .at(native.publicUrl)
      .get(`/v1/companies/${ids.company}/runnable-blockers`, { 'X-Tenant-Id': other })
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/companies/${randomUUID()}/runnable-blockers`, h)
      .expect(404);
    const f = await find(ids.company!, undefined, carol);
    expect(f.items[0]).toMatchObject({
      task: { id: t.A },
      startPermitted: false,
      startLabel: 'Owners, admins and members can start a run',
    });
    await carol.post(`/v1/tasks/${t.A}/runs`, { agentId: ids.sam }, h).expect(403);
  });
});
