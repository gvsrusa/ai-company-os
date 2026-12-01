import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  ReviewerAssignment,
  ReviewerCandidates,
  Task,
  TaskDetail,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0094: a review is assigned only to someone who can decide it (an active member whose role
 * holds `task.review`), the picker reads that same set, and a reviewer who later loses
 * eligibility shows up as a repair item for owners and admins until the review is reassigned
 * with the task's version. Real PostgreSQL and Keycloak tokens; states only a run reaches are
 * arranged, as are suspensions (a membership's state).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant; later a member here
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const create = (body: Record<string, unknown>, who = alice) =>
  who.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Review me', ...body }, h);
const patch = (id: string, v: number, body: Record<string, unknown>, who = alice) =>
  who.patch(`/v1/tasks/${id}`, body, ifm(v));
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const assignment = async (id: string, who = alice) => {
  const user =
    who === dave ? 'dave@alpha.test' : who === carol ? 'carol@alpha.test' : 'alice@alpha.test';
  const path = `/v1/tasks/${id}/reviewer-assignment`;
  const [firstApiResponse, rust] = await Promise.all(
    [who, client(native.publicUrl, user)].map(async (c) =>
      ReviewerAssignment.parse((await c.get(path, h).expect(200)).body),
    ),
  );
  expect({ ...rust, observedAt: firstApiResponse.observedAt }).toEqual(firstApiResponse);
  return rust;
};
const queue = async (who: ApiClient) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=reviewer_unavailable&limit=100`)
        .expect(200)
    ).body,
  ).items;
async function inReview(taskId: string) {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
const setState = (userId: string, state: 'active' | 'suspended') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
    state,
  ]);
function rejected(
  body: { code?: string; errors?: { path: string; message: string }[] },
  re: RegExp,
) {
  expect(body.code).toBe('validation_failed');
  expect(body.errors).toEqual([{ path: 'reviewerUserId', message: expect.stringMatching(re) }]);
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'reviewers');
  bobTenant = await createTenant(bob, 'reviewers-other');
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
  bh = { 'X-Tenant-Id': bobTenant };
  p = await seedPortfolio(alice, tenant);
  ids.alice = await me(alice);
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  ids.bob = await me(bob);
  // The tenant's service principal and its 'service' membership (created on first use).
  ids.service = (
    await db.su.query<{ id: string }>(`SELECT auth.service_principal($1) AS id`, [tenant])
  ).rows[0]!.id;
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('assigning a reviewer (ADR-0094)', () => {
  it('rejects an auditor, a service identity and another tenant’s user on create', async () => {
    rejected((await create({ reviewerUserId: ids.carol }).expect(400)).body, /auditor/);
    rejected((await create({ reviewerUserId: ids.bob }).expect(400)).body, /not a member/);
    rejected((await create({ reviewerUserId: ids.service }).expect(400)).body, /not a member/);
    rejected((await create({ reviewerUserId: randomUUID() }).expect(400)).body, /not a member/);
    const t = Task.parse((await create({ reviewerUserId: ids.dave }).expect(201)).body);
    expect(t.reviewerUserId).toBe(ids.dave);
  });

  it('rejects the same on edit, and a suspended member; keeps self-nomination rules', async () => {
    const t = Task.parse((await create({}).expect(201)).body);
    rejected(
      (await patch(t.id, t.version, { reviewerUserId: ids.carol }).expect(400)).body,
      /auditor/,
    );
    rejected(
      (await patch(t.id, t.version, { reviewerUserId: ids.service }).expect(400)).body,
      /not a member/,
    );
    rejected(
      (await patch(t.id, t.version, { reviewerUserId: ids.bob }).expect(400)).body,
      /not a member/,
    );
    // A member cannot name themselves (unchanged rule); an owner may.
    const forDave = Task.parse((await create({}, dave).expect(201)).body);
    await patch(forDave.id, forDave.version, { reviewerUserId: ids.dave }, dave).expect(403);
    const own = Task.parse(
      (await patch(t.id, t.version, { reviewerUserId: ids.alice }).expect(200)).body,
    );
    expect(own.reviewerUserId).toBe(ids.alice);
    // Bob joins as a member, then is suspended: no longer assignable.
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await bob.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    await setState(ids.bob, 'suspended');
    rejected(
      (await patch(t.id, own.version, { reviewerUserId: ids.bob }).expect(400)).body,
      /suspended/,
    );
    rejected((await create({ reviewerUserId: ids.bob }).expect(400)).body, /suspended/);
    await setState(ids.bob, 'active');
    const toBob = Task.parse(
      (await patch(t.id, own.version, { reviewerUserId: ids.bob }).expect(200)).body,
    );
    expect(toBob.reviewerUserId).toBe(ids.bob);
  });

  it('the picker offers exactly the eligible role set', async () => {
    const c = ReviewerCandidates.parse(
      (await dave.get(`/v1/tenants/${tenant}/reviewer-candidates`).expect(200)).body,
    );
    const picker = `/v1/tenants/${tenant}/reviewer-candidates`;
    expect(
      (await client(native.publicUrl, 'dave@alpha.test').get(picker).expect(200)).body,
    ).toEqual(c);
    expect(c.roles).toEqual(['owner', 'admin', 'member']);
    const got = c.items.map((x) => x.userId);
    expect(got).toEqual(expect.arrayContaining([ids.alice, ids.dave, ids.bob]));
    expect(got).not.toContain(ids.carol);
    expect(got).not.toContain(ids.service);
    await setState(ids.bob, 'suspended');
    const later = ReviewerCandidates.parse(
      (await alice.get(`/v1/tenants/${tenant}/reviewer-candidates`).expect(200)).body,
    );
    expect(
      (await client(native.publicUrl, 'alice@alpha.test').get(picker).expect(200)).body,
    ).toEqual(later);
    expect(later.items.map((x) => x.userId)).not.toContain(ids.bob);
    await setState(ids.bob, 'active');
    // Another tenant's owner reads their own tenant only.
    await bob.get(`/v1/tenants/${bobTenant}/reviewer-candidates`).expect(200);
  });
});

describe('a reviewer who loses eligibility (ADR-0094)', () => {
  it('is shown with the reason and repaired by a version-checked reassignment', async () => {
    const t = Task.parse(
      (await create({ title: 'Stranded review', reviewerUserId: ids.bob }).expect(201)).body,
    );
    await inReview(t.id);
    expect(await assignment(t.id)).toMatchObject({
      status: 'eligible',
      reason: null,
      mayReassign: true,
    });
    expect((await queue(alice)).map((i) => i.record.id)).not.toContain(t.id);

    await setState(ids.bob, 'suspended');
    const a = await assignment(t.id);
    expect(a).toMatchObject({
      taskId: t.id,
      reviewerUserId: ids.bob,
      status: 'ineligible',
      reason: 'suspended',
      detail: 'The named reviewer is suspended.',
      mayReassign: true,
    });
    // The auditor sees why; a member who is not the reviewer may not reassign it.
    expect(await assignment(t.id, carol)).toMatchObject({
      status: 'ineligible',
      mayReassign: false,
    });
    expect(await assignment(t.id, dave)).toMatchObject({
      status: 'ineligible',
      mayReassign: false,
    });
    // Nobody can decide it now: not the owner, not another member.
    const v = (await detail(t.id)).task.version;
    for (const who of [alice, dave])
      await who
        .post(`/v1/tasks/${t.id}/transitions`, { to: 'accepted', reason: 'ok' }, ifm(v))
        .expect(403);
    // Owners and admins get a repair item; members and auditors do not.
    const item = (await queue(alice)).find((i) => i.record.id === t.id);
    expect(item).toMatchObject({
      kind: 'reviewer_unavailable',
      actor: { type: 'role', role: 'admin' },
      link: { resource: 'task', id: t.id, tab: null, anchor: 'reviewer' },
      project: { id: p.commerceProject },
    });
    expect(item!.detail).toContain('is suspended');
    expect((await queue(dave)).map((i) => i.record.id)).not.toContain(t.id);
    expect((await queue(carol)).map((i) => i.record.id)).not.toContain(t.id);
    // The original assignment stays visible and survives an unrelated edit.
    const edited = Task.parse(
      (await patch(t.id, v, { title: 'Stranded review (edited)' }).expect(200)).body,
    );
    expect(edited.reviewerUserId).toBe(ids.bob);
    // A member cannot take it over.
    await patch(t.id, edited.version, { reviewerUserId: ids.alice }, dave).expect(403);

    // Two owners' replacements race on the same version: one wins, the stale one fails.
    const [r1, r2] = await Promise.all([
      patch(t.id, edited.version, { reviewerUserId: ids.dave }),
      patch(t.id, edited.version, { reviewerUserId: ids.alice }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 412]);
    const won = r1.status === 200 ? ids.dave : ids.alice;
    const after = await assignment(t.id);
    expect(after).toMatchObject({ reviewerUserId: won, status: 'eligible', reason: null });
    expect((await queue(alice)).map((i) => i.record.id)).not.toContain(t.id);
    if (won !== ids.dave) {
      const cur = (await detail(t.id)).task.version;
      await patch(t.id, cur, { reviewerUserId: ids.dave }).expect(200);
    }

    // Repairing grants no review authority: alice reassigned it and still cannot accept.
    const cur = (await detail(t.id)).task.version;
    await alice
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'accepted', reason: 'ok' }, ifm(cur))
      .expect(403);
    await dave
      .post(`/v1/tasks/${t.id}/transitions`, { to: 'accepted', reason: 'Meets it' }, ifm(cur))
      .expect(200);
    await setState(ids.bob, 'active');
  });

  it('an auditor demotion strands the review too; other tenants see nothing', async () => {
    const t = Task.parse(
      (await create({ title: 'Demoted', reviewerUserId: ids.dave }).expect(201)).body,
    );
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      expect(await assignment(t.id)).toMatchObject({
        status: 'ineligible',
        reason: 'role_cannot_review',
      });
      expect((await queue(alice)).find((i) => i.record.id === t.id)?.detail).toContain(
        'an auditor',
      );
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/tasks/${t.id}/reviewer-assignment`, bh)
      .expect(404);
    await bob.get(`/v1/tasks/${t.id}/reviewer-assignment`, bh).expect(404);
    await alice.get(`/v1/tasks/${randomUUID()}/reviewer-assignment`, h).expect(404);
    await alice.get(`/v1/tasks/not-a-uuid/reviewer-assignment`, h).expect(400);
    // Bob, a member here, has no repair items (he is not an owner or admin of this tenant).
    const bq = WorkQueuePage.parse(
      (
        await bob
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?kind=reviewer_unavailable`)
          .expect(200)
      ).body,
    );
    expect(bq.items).toEqual([]);
  });
});
