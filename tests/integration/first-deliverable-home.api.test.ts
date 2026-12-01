import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  FirstDeliverableResume,
  InvitationCreated,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0138: "Continue first deliverable" on organization Home follows a real organization from an
 * empty company to its first accepted deliverable, recomputed on every read and always saying
 * what the project's own checklist says. Real PostgreSQL and Keycloak tokens; what only a run
 * produces (run records, task states a run reaches, a pull request, a baseline check) and an
 * acceptance from before receipts were kept are arranged, as in first-deliverable.api.test.ts.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, sets up the work
let carol: ApiClient; // auditor: reads, may start nothing
let dave: ApiClient; // member, the teammate who reviews
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
type Resume = ReturnType<typeof FirstDeliverableResume.parse>;

const resume = async (who = alice, project?: string): Promise<Resume> =>
  FirstDeliverableResume.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable${project ? `?project=${project}` : ''}`)
        .expect(200)
    ).body,
  );
const checklist = async (project: string, who = alice) =>
  CodingSetup.parse(
    (await who.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );
/** The step Home names must be the checklist's own next step. */
const expectSameNext = async (r: Resume, who = alice) => {
  const s = await checklist(r.selected!.project.id, who);
  const next =
    s.steps.find((x) => x.state === 'todo') ?? s.steps.find((x) => x.state === 'waiting') ?? null;
  expect(r.selected!.next).toEqual(next);
  expect(r.selected!.total).toBe(s.steps.length);
};
const version = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task.version;
async function moveTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
/** What starting anything would leave behind: runs, run authorizations, baseline checks. */
const started = async () =>
  (
    await db.su.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM agent_runs) + (SELECT count(*) FROM task_run_intents)
            + (SELECT count(*) FROM repository_baseline_checks) AS n`,
    )
  ).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'home-first-deliverable');
  bh = { 'X-Tenant-Id': await createTenant(bob, 'home-first-deliverable-other') };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Continue first deliverable from Home (ADR-0138)', () => {
  it('follows an organization from empty to its accepted first deliverable', async () => {
    const before = await started();
    expect(await resume()).toMatchObject({
      candidates: [],
      more: false,
      selected: null,
      accepted: null,
    });

    // An empty company: still nothing to continue (Home offers its creation forms instead).
    const acme = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
        .expect(201)
    ).body.id as string;
    expect((await resume()).candidates).toEqual([]);

    // The first project: the destination is its checklist's first step.
    const shop = (
      await alice
        .post(`/v1/companies/${acme}/projects`, { slug: 'shop', name: 'Shop' }, h)
        .expect(201)
    ).body.id as string;
    let r = await resume();
    expect(r.candidates.map((c) => [c.company.name, c.project.name])).toEqual([['Acme', 'Shop']]);
    expect(r.selected).toMatchObject({
      project: { id: shop, name: 'Shop' },
      company: { id: acme, name: 'Acme' },
      delivering: false,
      next: { state: 'todo' },
    });
    await expectSameNext(r);

    // A second company with an identically named project: told apart by company.
    const beta = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'beta', name: 'Beta' })
        .expect(201)
    ).body.id as string;
    const betaShop = (
      await alice
        .post(`/v1/companies/${beta}/projects`, { slug: 'shop', name: 'Shop' }, h)
        .expect(201)
    ).body.id as string;
    r = await resume();
    expect(r.candidates.map((c) => [c.company.name, c.project.name]).sort()).toEqual([
      ['Acme', 'Shop'],
      ['Beta', 'Shop'],
    ]);
    // Newest activity first, so the project just created is the default.
    expect(r.selected!.project.id).toBe(betaShop);
    expect((await resume(alice, shop)).selected).toMatchObject({
      project: { id: shop },
      company: { id: acme, name: 'Acme' },
    });
    expect((await resume(alice, betaShop)).selected).toMatchObject({
      project: { id: betaShop },
      company: { id: beta, name: 'Beta' },
    });

    // Prerequisites: an application with a verified repository on an active GitHub connection,
    // an AI employee who can change code, and the execution policy allowing it.
    const cur = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${acme}/execution-policy`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/companies/${acme}/execution-policy`,
        {
          allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
          allowedModelRoutes: ['test:scripted'],
          maxSteps: 8,
          maxToolCalls: 8,
          maxTotalTokens: cur.maxTotalTokens,
          maxDurationSeconds: 600,
          maxCostMicros: cur.maxCostMicros,
          routing: cur.routing,
          sandboxNetwork: cur.sandboxNetwork,
        },
        ifm(cur.version),
      )
      .expect(200);
    const ref = `env:${tenantSecretPrefix(tenant)}HOME_GH_TOKEN`;
    process.env[ref.slice(4)] = 'test-only-repo-token';
    const connection = (
      await alice
        .post(`/v1/companies/${acme}/connections`, { displayName: 'GitHub', credentialRef: ref }, h)
        .expect(201)
    ).body.id as string;
    await db.su.query(
      `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
      [connection],
    );
    const coder = (
      await alice
        .post(
          `/v1/companies/${acme}/agents`,
          {
            slug: 'cody',
            name: 'Cody',
            roleTitle: 'Engineer',
            instructions: 'Change the repository as asked.',
            allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    ids.acme = acme;
    ids.coder = coder;
    const product = (
      await alice
        .post(`/v1/companies/${acme}/products`, { slug: 'shop', name: 'Shop' }, h)
        .expect(201)
    ).body.id as string;
    const app = (
      await alice
        .post(
          `/v1/companies/${acme}/applications`,
          { slug: 'shop-web', name: 'Shop web', productId: product, owningProjectId: shop },
          h,
        )
        .expect(201)
    ).body.id as string;
    const repo = (
      await alice
        .post(`/v1/applications/${app}/repositories`, { url: 'https://github.com/acme/shop' }, h)
        .expect(201)
    ).body.id as string;
    await db.su.query(
      `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
      [repo, connection],
    );
    const work = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${shop}/tasks`,
            {
              title: 'Add a checkout note',
              description: 'Write NOTE.md.',
              acceptanceCriteria: ['NOTE.md says hello'],
              repositoryId: repo,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    // The task's change makes Shop the most recent; Home now returns to it by default.
    r = await resume();
    expect(r.selected!.project.id).toBe(shop);
    await expectSameNext(r);

    // A failed first attempt: Home names the failed run's next task action.
    const run = async (state: string) =>
      (
        await db.su.query<{ id: string }>(
          `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason)
           VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":8,"maxToolCalls":8,"maxCostMicros":1000000,"maxTotalTokens":60000,"maxDurationSeconds":600}',ARRAY['workspace_write'],$8,'{"steps":1,"toolCalls":0,"costMicros":0,"promptTokens":10,"completionTokens":10}',$9,now(),$10,$11) RETURNING id`,
          [
            tenant,
            acme,
            shop,
            work.id,
            coder,
            `sha256:${'a'.repeat(64)}`,
            `wf-${randomUUID()}`,
            ids.alice,
            state,
            state === 'failed' ? 'failed' : 'completed_unverified',
            state === 'failed' ? 'model timed out' : null,
          ],
        )
      ).rows[0]!.id;
    await alice
      .post(`/v1/tasks/${work.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(work.version))
      .expect(200);
    await moveTo(work.id, 'running', 'failed');
    const first = await run('failed');
    r = await resume();
    expect(r.selected).toMatchObject({
      project: { id: shop },
      delivering: true,
      next: {
        key: 'inspect_result',
        state: 'todo',
        nextAction: { kind: 'retry_task', permitted: true, target: { id: work.id } },
      },
    });
    expect(r.selected!.next!.links[0]!.subject).toEqual({ type: 'run', id: first });
    await expectSameNext(r);

    // The replacement run succeeds, opens a pull request with passing checks, and a baseline
    // check passes: none of it is acceptance, so the project stays in setup, waiting on review.
    await alice
      .post(
        `/v1/tasks/${work.id}/transitions`,
        { to: 'ready', reason: 'retry' },
        ifm(await version(work.id)),
      )
      .expect(200);
    await moveTo(work.id, 'running', 'in_review');
    const second = await run('succeeded');
    await db.su.query(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, observed_at)
       VALUES ($1,$2,$3,$4,$5,7,'https://github.com/acme/shop/pull/7','aicos/note',$6,'main',$7,'open','success',now())`,
      [tenant, acme, repo, work.id, second, 'b'.repeat(40), 'c'.repeat(40)],
    );
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `INSERT INTO repository_baseline_checks (tenant_id, company_id, project_id, task_id, agent_id, repository_id, connection_id, owner_name, repo_name, default_branch, commit_sha, test_profile, runner_image, execution, status, report, log, log_sha256, requested_by, deadline_at, started_at, finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'acme','shop','main',$8,'{"runner":"node_test","version":1}',$9,'platform','completed',$10,'ok',$11,$12,now(),now(),now())`,
        [
          tenant,
          acme,
          shop,
          work.id,
          coder,
          repo,
          connection,
          'c'.repeat(40),
          `node:22@sha256:${'d'.repeat(64)}`,
          JSON.stringify({
            runner: 'node_test',
            profileVersion: 1,
            command: 'node --test',
            image: 'node:22',
            outcome: 'passed',
            tests: 3,
            failed: 0,
            passed: true,
            exitCode: 0,
            timedOut: false,
            logSha256: null,
          }),
          `sha256:${'e'.repeat(64)}`,
          ids.alice,
        ],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    r = await resume();
    expect(r.accepted).toBeNull();
    expect(r.candidates.map((c) => c.project.id)).toContain(shop);
    expect(r.selected).toMatchObject({
      project: { id: shop },
      next: {
        key: 'review_decision',
        state: 'todo',
        // Alice created the work; her teammate is the one who may review it.
        nextAction: { kind: 'review_task', permitted: false },
      },
    });
    await expectSameNext(r);
    // The teammate who may review sees the same step, permitted.
    const forDave = await resume(dave, shop);
    expect(forDave.selected!.next).toMatchObject({
      key: 'review_decision',
      nextAction: { kind: 'review_task', permitted: true, target: { id: work.id } },
    });
    await expectSameNext(forDave, dave);
    // A viewer without start or review authority follows the same progress and may act on none.
    const forCarol = await resume(carol, shop);
    expect(forCarol.selected!.next!.key).toBe('review_decision');
    expect(forCarol.selected!.next!.nextAction?.permitted).toBe(false);
    await expectSameNext(forCarol, carol);

    // The teammate accepts in another tab; Alice's next Home read says so and moves on.
    await dave
      .post(
        `/v1/tasks/${work.id}/transitions`,
        { to: 'accepted', reason: 'Meets the criteria' },
        ifm(await version(work.id)),
      )
      .expect(200);
    r = await resume(alice, shop);
    expect(r.accepted).toMatchObject({
      project: { id: shop, name: 'Shop' },
      company: { id: acme, name: 'Acme' },
      taskId: work.id,
      taskTitle: 'Add a checkout note',
      acceptedBy: ids.dave,
    });
    expect(r.candidates.map((c) => c.project.id)).toEqual([betaShop]);
    expect(r.selected!.project.id).toBe(betaShop);

    // Reading Home never started a check, an authorization or a run.
    const after = Number(await started());
    // The arranged runs and baseline check are the only new records (two runs, one check).
    expect(after).toBe(Number(before) + 3);
  });

  it('a cancelled attempt sends Home back to choosing the next task', async () => {
    const kiosk = (
      await alice
        .post(`/v1/companies/${ids.acme}/projects`, { slug: 'kiosk', name: 'Kiosk' }, h)
        .expect(201)
    ).body.id as string;
    const t = Task.parse(
      (await alice.post(`/v1/projects/${kiosk}/tasks`, { title: 'Kiosk screen' }, h).expect(201))
        .body,
    );
    await moveTo(t.id, 'ready', 'running', 'failed');
    await db.su.query(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason)
         VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":8,"maxToolCalls":8,"maxCostMicros":1000000,"maxTotalTokens":60000,"maxDurationSeconds":600}',ARRAY['workspace_write'],$8,'{"steps":1,"toolCalls":0,"costMicros":0,"promptTokens":10,"completionTokens":10}','failed',now(),'failed','model timed out') RETURNING id`,
      [
        tenant,
        ids.acme,
        kiosk,
        t.id,
        ids.coder,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    );
    let r = await resume(alice, kiosk);
    // Kiosk has no application yet, so that is still the first step to do; delivery has begun.
    expect(r.selected).toMatchObject({ delivering: true, next: { key: 'application' } });
    await expectSameNext(r);
    await alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'cancelled', reason: 'wrong approach' },
        ifm(await version(t.id)),
      )
      .expect(200);
    r = await resume(alice, kiosk);
    expect(r.selected!.project.id).toBe(kiosk);
    expect(r.selected!.delivering).toBe(false);
    expect((await checklist(kiosk)).rescanning).toBe(true);
    await expectSameNext(r);
  });

  it('an acceptance from before receipts were kept completes it too', async () => {
    const legacyCo = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'legacy', name: 'Legacy' })
        .expect(201)
    ).body.id as string;
    const legacy = (
      await alice
        .post(`/v1/companies/${legacyCo}/projects`, { slug: 'ledger', name: 'Ledger' }, h)
        .expect(201)
    ).body.id as string;
    expect((await resume()).candidates.map((c) => c.project.id)).toContain(legacy);
    const t = Task.parse(
      (await alice.post(`/v1/projects/${legacy}/tasks`, { title: 'Old ledger fix' }, h).expect(201))
        .body,
    );
    await moveTo(t.id, 'ready', 'running', 'in_review', 'accepted');
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'done long ago',$5,'2026-01-05T10:00:00Z')`,
      [tenant, legacyCo, t.id, ids.dave, randomUUID()],
    );
    const r = await resume(alice, legacy);
    expect(r.candidates.map((c) => c.project.id)).not.toContain(legacy);
    expect(r.accepted).toMatchObject({
      project: { id: legacy },
      taskId: t.id,
      acceptedBy: ids.dave,
      acceptedAt: '2026-01-05T10:00:00.000Z',
    });
  });

  it('refuses another tenant’s project, an unknown one and malformed input', async () => {
    const someProject = (await resume()).candidates[0]!.project.id;
    const other = bh['X-Tenant-Id']!;
    // Bob's own tenant cannot reach Alice's project by id: not found, as if it did not exist.
    const foreign = await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${other}/first-deliverable?project=${someProject}`)
      .expect(404);
    expect(foreign.body.code).toBe('not_found');
    expect(
      FirstDeliverableResume.parse(
        (await bob.at(native.publicUrl).get(`/v1/tenants/${other}/first-deliverable`).expect(200))
          .body,
      ).candidates,
    ).toEqual([]);
    // Nor read Alice's tenant at all without a membership.
    const denied = await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/first-deliverable`);
    expect([403, 404]).toContain(denied.status);
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable?project=${randomUUID()}`)
      .expect(404);
    expect(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/first-deliverable?project=nope`)
          .expect(400)
      ).body.code,
    ).toBe('validation_failed');
    expect(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/first-deliverable?other=1`)
          .expect(400)
      ).body.code,
    ).toBe('validation_failed');
  });
});
