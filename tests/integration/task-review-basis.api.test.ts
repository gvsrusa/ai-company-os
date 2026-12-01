import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, Task, TaskDetail } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * TaskDetail tells the caller who may review and what still blocks the task (ADR-0065 §1), by
 * the same rules the mutations enforce (ADR-0061): `reviewBasis` from the one review rule and
 * `blockingTaskIds` from the effective open dependencies. The mutations still re-check. Real
 * PostgreSQL and Keycloak tokens; a task entering review (what a finished run does) and a
 * delivered capability request are arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner, the founder
let dave: ApiClient; // member, joins part-way
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

async function task(title: string, project = p.commerceProject, reviewerUserId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(reviewerUserId ? { reviewerUserId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  );
}
async function intoReview(taskId: string) {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
const detail = async (who: ApiClient, id: string) =>
  TaskDetail.parse((await who.get(`/v1/tasks/${id}`, h).expect(200)).body);
const decide = async (who: ApiClient, id: string, to: 'accepted' | 'ready', status: number) =>
  who
    .post(
      `/v1/tasks/${id}/transitions`,
      { to, reason: to === 'accepted' ? 'meets the criteria' : 'fix the totals' },
      { ...h, 'If-Match': `"${(await detail(alice, id)).task.version}"` },
    )
    .expect(status);
const dependOn = (taskId: string, on: string) =>
  alice
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: on, reason: 'needs it' }, h)
    .expect(201);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'review-basis');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.bobTenant = await createTenant(bob, 'review-basis-other');
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('who may review, as the task page sees it', () => {
  let own: string;
  it('a sole founder may review their own task, and the detail says so', async () => {
    own = (await task('Ship the pricing page')).id;
    await intoReview(own);
    expect((await detail(alice, own)).reviewBasis).toBe('sole_reviewer');
  });

  it('a second member who may review: the founder loses the basis and gets 403; the member gains it', async () => {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    expect((await detail(alice, own)).reviewBasis).toBeNull();
    await decide(alice, own, 'accepted', 403);
    await decide(alice, own, 'ready', 403);
    expect((await detail(dave, own)).reviewBasis).toBe('reviewer');
    await decide(dave, own, 'accepted', 200);
  });

  it('a named reviewer is the only one: others have no basis and get 403', async () => {
    const t = (await task('Fix the signup copy', p.commerceProject, ids.dave)).id;
    await intoReview(t);
    expect((await detail(dave, t)).reviewBasis).toBe('named_reviewer');
    expect((await detail(alice, t)).reviewBasis).toBeNull();
    await decide(alice, t, 'accepted', 403);
    await decide(dave, t, 'ready', 200);
  });

  it('another tenant cannot read the task at all', async () => {
    await bob.get(`/v1/tasks/${own}`, { 'X-Tenant-Id': ids.bobTenant }).expect(404);
    await bob.get(`/v1/tasks/${own}`, h).expect(404);
  });
});

describe('what still blocks a task', () => {
  it('a delivered capability no longer blocks; an unrelated open dependency still does', async () => {
    const w = (await task('Show refunds')).id;
    const provider = (await task('Expose refunds', p.analyticsProject)).id;
    const other = (await task('Agree the refund wording')).id;
    await dependOn(w, provider);
    await dependOn(w, other);
    // The provider task is still in review (a named reviewer holds it), but its capability
    // request was delivered: the delivery released the consumer task.
    await intoReview(provider);
    const cr = await db.su.query<{ id: string }>(
      `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id,
         provider_application_id, provider_project_id, title, requested_outcome, acceptance_criteria,
         gap_evidence, target_environment, data_classification, priority, requested_by, state, provider_task_id)
       VALUES ($1,$2,$3,$4,$5,$6,'Refund totals','outcome','["x"]','gap','staging','internal',3,$7,'published',$8)
       RETURNING id`,
      [
        tenant,
        p.company,
        p.commerceProject,
        p.commerceApp,
        p.analyticsApp,
        p.analyticsProject,
        ids.alice,
        provider,
      ],
    );
    await db.su.query(
      `INSERT INTO capability_request_links (tenant_id, company_id, request_id, blocked_task_id) VALUES ($1,$2,$3,$4)`,
      [tenant, p.company, cr.rows[0]!.id, w],
    );
    const d = await detail(alice, w);
    // Every dependency stays visible; only the unrelated one blocks.
    expect(d.dependsOn.map((x) => x.taskId).sort()).toEqual([provider, other].sort());
    expect(d.blockingTaskIds).toEqual([other]);
    // The ready transition agrees: it names the unrelated task.
    const r = await alice
      .post(
        `/v1/tasks/${w}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...h, 'If-Match': `"${d.task.version}"` },
      )
      .expect(409);
    expect(r.body.detail).toContain(other);

    // Once the unrelated work is cancelled nothing blocks, and the task can become ready.
    const o = await detail(alice, other);
    await alice
      .post(
        `/v1/tasks/${other}/transitions`,
        { to: 'cancelled', reason: 'not needed' },
        { ...h, 'If-Match': `"${o.task.version}"` },
      )
      .expect(200);
    const after = await detail(alice, w);
    expect(after.blockingTaskIds).toEqual([]);
    expect(after.dependsOn).toHaveLength(2);
    await alice
      .post(
        `/v1/tasks/${w}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...h, 'If-Match': `"${after.task.version}"` },
      )
      .expect(200);
  });
});
