import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  InvitationCreated,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0106: an incomplete first-run pair scan continues ("Check more pairs") from a signed
 * position bound to tenant, project and requested task, without repeating the pairs already
 * judged. A changed candidate ordering restarts the scan cleanly; a cursor from another project,
 * task or tenant is refused. Browsing starts, holds and records nothing, and a start re-checks.
 * Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
type Setup = ReturnType<typeof CodingSetup.parse>;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const stepOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;
const setup = async (project: string, query: Record<string, string> = {}, who = alice) =>
  CodingSetup.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup?${new URLSearchParams(query).toString()}`, h)
        .expect(200)
    ).body,
  );

async function companyWith(slug: string, routes: string[]) {
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  if (routes.some((r) => r.startsWith('openai-compatible:')))
    await alice
      .post(
        `/v1/companies/${company}/model-endpoints`,
        {
          alias: 'paid',
          baseUrl: 'http://127.0.0.1:9/paid/v1',
          pricePer1kPromptMicros: 1000,
          pricePer1kCompletionMicros: 1000,
        },
        h,
      )
      .expect(201);
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: routes,
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: Math.max(cur.maxCostMicros, 100_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  return company;
}

/** A project owning an application with a verified repository on an active GitHub connection. */
async function projectWithRepo(company: string, slug: string) {
  const project = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: project },
        h,
      )
      .expect(201)
  ).body.id as string;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
      [tenant, company, ids.alice],
    )
  ).rows[0]!.id;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [repo, conn],
  );
  return { project, repo };
}

async function coder(company: string, slug: string, extra: Record<string, unknown> = {}) {
  return (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug,
          name: slug.charAt(0).toUpperCase() + slug.slice(1),
          roleTitle: 'Engineer',
          instructions: 'Change the code.',
          allowedTools: ['workspace_read', 'workspace_write'],
          modelRoutes: ['ollama:qwen3:4b'],
          ...extra,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function task(project: string, title: string, repositoryId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(repositoryId ? { repositoryId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}
const ready = (taskId: string) =>
  db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [taskId]);
/** `taskId` waits for `on` (arranged: the API refuses to make a waiting task ready). */
const waitsFor = (taskId: string, on: string) =>
  db.su.query(
    `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
     SELECT tenant_id, company_id, $1, $2, 'needs the schema' FROM tasks WHERE id = $1`,
    [taskId, on],
  );
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM tasks WHERE tenant_id = $1) AS tasks,
              (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM task_dependencies WHERE tenant_id = $1) AS dependencies,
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
  tenant = await createTenant(alice, 'first-run-scan');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'first-run-scan-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  // "crowd": eight employees on a private pool that never connected, then Nina, who can run.
  ids.crowd = await companyWith('crowd', ['ollama:qwen3:4b']);
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${ids.crowd}/worker-pools`, { name: 'Quiet box' }, h)
        .expect(201)
    ).body,
  );
  for (let i = 1; i <= 8; i += 1) await coder(ids.crowd, `offline${i}`, { workerPoolId: pool.id });
  ids.nina = await coder(ids.crowd, 'nina');
  const crowd = await projectWithRepo(ids.crowd, 'crowd');
  ids.crowdProject = crowd.project;
  ids.crowdTask = await task(crowd.project, 'Fix the search box', crowd.repo);
  await ready(ids.crowdTask);
  ids.crowdOther = await task(crowd.project, 'Fix the footer', crowd.repo);
  await ready(ids.crowdOther);

  // "solo": one employee; twenty-one ready tasks wait for a gate, the twenty-second can run.
  ids.solo = await companyWith('solo', ['ollama:qwen3:4b']);
  ids.sam = await coder(ids.solo, 'sam');
  const deep = await projectWithRepo(ids.solo, 'deep');
  ids.deep = deep.project;
  ids.gate = await task(deep.project, 'Agree the API', deep.repo);
  for (let i = 1; i <= 21; i += 1) {
    const id = await task(deep.project, `Waiting task ${i}`, deep.repo);
    await ready(id);
    await waitsFor(id, ids.gate);
  }
  ids.deepRunnable = await task(deep.project, 'Runnable task 22', deep.repo);
  await ready(ids.deepRunnable);
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('the only runnable employee is ninth for one task', () => {
  it('page one stops at the preview bound; "check more pairs" reaches the ninth only', async () => {
    const before = await sideEffects();
    const one = await setup(ids.crowdProject!, { task: ids.crowdTask! });
    expect(one.pairing).toMatchObject({
      outcome: 'blocked',
      requestedTaskId: ids.crowdTask,
      evaluated: 8,
      checked: 8,
      judged: 8,
      candidates: 9,
      complete: false,
      continued: false,
      restarted: false,
    });
    expect(one.pairing!.agentId).not.toBe(ids.nina);
    expect(one.pairing!.cursor).toEqual(expect.any(String));
    expect(stepOf(one, 'run_preview').evidence).toContain(
      'Judged 8 of 9 task and employee pairs (8 run previews) and none can start yet; check more pairs',
    );

    const two = await setup(ids.crowdProject!, {
      task: ids.crowdTask!,
      cursor: one.pairing!.cursor!,
    });
    // One new preview: page one's eight pairs are not judged again. ADR-0182: seven of the
    // eight employee skips are rechecked first (charged to the preview bound, not to the pairs
    // checked); the eighth stays skipped, to be rechecked first should the scan go on.
    expect(two.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: ids.crowdTask,
      agentId: ids.nina,
      requestedTaskId: ids.crowdTask,
      evaluated: 8,
      checked: 9,
      judged: 9,
      complete: true,
      continued: true,
      restarted: false,
      cursor: null,
    });
    expect(stepOf(two, 'run_preview')).toMatchObject({
      state: 'done',
      nextAction: {
        kind: 'start_run',
        target: { type: 'task', id: ids.crowdTask, agentId: ids.nina },
      },
    });
    expect(stepOf(two, 'run_preview').evidence).toContain(
      'Checked 9 task and employee pairs to find one that can start.',
    );
    // An auditor may browse the same scan; nothing is started, held or recorded.
    await setup(ids.crowdProject!, { task: ids.crowdTask!, cursor: one.pairing!.cursor! }, carol);
    expect(await sideEffects()).toEqual(before);
  });

  it('a cursor is bound to its tenant, project and requested task', async () => {
    const one = await setup(ids.crowdProject!, { task: ids.crowdTask! });
    const cursor = one.pairing!.cursor!;
    const get = (project: string, q: Record<string, string>, who = alice, hh = h) =>
      who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup?${new URLSearchParams(q).toString()}`, hh);
    // Another task of the same project, or the unrequested search.
    expect(
      (await get(ids.crowdProject!, { task: ids.crowdOther!, cursor }).expect(400)).body.code,
    ).toBe('invalid_cursor');
    expect((await get(ids.crowdProject!, { cursor }).expect(400)).body.code).toBe('invalid_cursor');
    // Another project of the same tenant.
    expect((await get(ids.deep!, { cursor }).expect(400)).body.code).toBe('invalid_cursor');
    // Altered or forged.
    const [payload, tag] = cursor.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), next: 0 }),
    ).toString('base64url');
    await get(ids.crowdProject!, { task: ids.crowdTask!, cursor: `${forged}.${tag}` }).expect(400);
    await get(ids.crowdProject!, { task: ids.crowdTask!, cursor: 'nope' }).expect(400);
    await get(ids.crowdProject!, { task: ids.crowdTask!, cursor: '' }).expect(400);
    // Another tenant: the project does not exist for it.
    await get(ids.crowdProject!, { task: ids.crowdTask!, cursor }, bob, bh).expect(404);
    await get(ids.crowdProject!, { task: ids.crowdTask!, cursor }, bob, h).expect(404);
  });

  it('an assignment changed between pages restarts the scan cleanly', async () => {
    const one = await setup(ids.crowdProject!, { task: ids.crowdTask! });
    expect(one.pairing?.complete).toBe(false);
    await db.su.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [
      ids.crowdTask,
      ids.nina,
    ]);
    try {
      const two = await setup(ids.crowdProject!, {
        task: ids.crowdTask!,
        cursor: one.pairing!.cursor!,
      });
      // The assignee now goes first: a fresh scan from the first pair, not page two.
      expect(two.pairing).toMatchObject({
        outcome: 'runnable',
        agentId: ids.nina,
        evaluated: 1,
        checked: 1,
        judged: 1,
        continued: false,
        restarted: true,
        cursor: null,
      });
      expect(stepOf(two, 'run_preview').evidence).toContain(
        'The tasks or employees changed since the last page, so this is a fresh scan.',
      );
    } finally {
      await db.su.query(`UPDATE tasks SET assignee_agent_id = NULL WHERE id = $1`, [ids.crowdTask]);
    }
  });
});

describe('the only runnable task is beyond the first twenty', () => {
  it('continues page by page, reports exhaustion only at the end, and a start re-checks', async () => {
    const before = await sideEffects();
    const pages: Setup[] = [await setup(ids.deep!)];
    // The task picker lists twenty other ready tasks; the runnable one is not among them.
    expect(pages[0]!.pairing!.alternatives).toHaveLength(20);
    expect(pages[0]!.pairing!.alternatives.map((a) => a.id)).not.toContain(ids.deepRunnable);
    while (pages.at(-1)!.pairing!.cursor) {
      expect(pages.length).toBeLessThan(10);
      pages.push(await setup(ids.deep!, { cursor: pages.at(-1)!.pairing!.cursor! }));
    }
    // Five tasks per page, each judged once: pages 1–4 blocked and incomplete, page 5 finds it.
    expect(pages).toHaveLength(5);
    pages.slice(0, 4).forEach((p, k) => {
      expect(p.pairing).toMatchObject({
        outcome: 'blocked',
        complete: false,
        evaluated: 5,
        checked: 5 * (k + 1),
        judged: 5 * (k + 1),
        candidates: 22,
        continued: k > 0,
        restarted: false,
      });
    });
    // Each page shows a pair of its own: no task is previewed twice.
    expect(new Set(pages.slice(0, 4).map((p) => p.pairing!.taskId)).size).toBe(4);
    const last = pages[4]!;
    expect(last.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: ids.deepRunnable,
      agentId: ids.sam,
      evaluated: 2,
      checked: 22,
      judged: 22,
      complete: true,
      continued: true,
      cursor: null,
    });
    expect(stepOf(last, 'run_preview').nextAction).toMatchObject({
      kind: 'start_run',
      target: { type: 'task', id: ids.deepRunnable, agentId: ids.sam },
    });
    expect(await sideEffects()).toEqual(before);

    // A dependency added after the pair was found: the start re-checks and refuses.
    await alice
      .post(
        `/v1/tasks/${ids.deepRunnable}/dependencies`,
        { dependsOnTaskId: ids.gate, reason: 'needs the API agreed' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const r = await alice
      .post(`/v1/tasks/${ids.deepRunnable}/runs`, { agentId: ids.sam }, h)
      .expect(409);
    expect(r.body.code).toBe('conflict');
    expect(r.body.detail).toContain('Agree the API');
    expect(
      (await db.su.query(`SELECT 1 FROM agent_runs WHERE tenant_id = $1`, [tenant])).rowCount,
    ).toBe(0);

    // Continuing page four's scan now judges the last pairs and only then reports exhaustion.
    const end = await setup(ids.deep!, { cursor: pages[3]!.pairing!.cursor! });
    expect(end.pairing).toMatchObject({
      outcome: 'blocked',
      complete: true,
      checked: 22,
      judged: 22,
      continued: true,
      cursor: null,
    });
    expect(stepOf(end, 'run_preview').evidence).toContain(
      'None of the 22 task and employee pairs can start now',
    );
    const held = await sideEffects();
    expect(held).toMatchObject({ runs: 0, intents: 0, reservations: 0 });
  });
});
