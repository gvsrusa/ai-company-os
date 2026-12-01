import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CapabilityQuestion,
  CapabilityRequest,
  InvitationCreated,
  MemberList,
  Task,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0125: the requester hands the open provider question to an eligible teammate, or an owner
 * recovers it when its holder can no longer answer. The handoff is bound to the question (its
 * clarification decision) and the request version; the requester stays the requester; only the
 * current holder may answer, and the same calculation decides My Work. A later question starts
 * with the requester again, and reinstatement never reclaims a question already handed on. Real
 * PostgreSQL with RLS and Keycloak tokens; every decision goes through the public API.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner: the provider team's decision maker
let dave: ApiClient; // member: the requester
let carol: ApiClient; // member: the teammate the question is handed to
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const queue = async (who: ApiClient, t = tenant) =>
  WorkQueuePage.parse(
    (await who.at(native.publicUrl).get(`/v1/tenants/${t}/work-queue?limit=100`).expect(200)).body,
  ).items;
const questionFor = async (who: ApiClient, requestId: string) =>
  (await queue(who)).filter((i) => i.kind === 'capability_question' && i.record.id === requestId);
const get = async (id: string) =>
  CapabilityRequest.parse((await alice.get(`/v1/capability-requests/${id}`, h).expect(200)).body);
const view = async (who: ApiClient, id: string) =>
  CapabilityQuestion.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/capability-requests/${id}/question`, h),
  );
const act = (who: ApiClient, id: string, version: number, action: string, reason: string) =>
  migrated
    .get(who)!
    .post(`/v1/capability-requests/${id}/actions`, { action, reason }, ifm(version));
const assign = (
  who: ApiClient,
  id: string,
  version: number,
  decisionId: string,
  assigneeId: string,
  reason = 'Away this week',
) =>
  migrated
    .get(who)!
    .post(
      `/v1/capability-requests/${id}/question/assignment`,
      { decisionId, assigneeId, reason },
      ifm(version),
    );

async function request(title: string) {
  const blocked = Task.parse(
    (
      await dave
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: `Integrate ${title}` }, h)
        .expect(201)
    ).body,
  );
  const cr = CapabilityRequest.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/capability-requests`,
          {
            requesterProjectId: p.analyticsProject,
            consumerApplicationId: p.analyticsApp,
            providerApplicationId: p.commerceApp,
            title,
            requestedOutcome: 'Net revenue per order.',
            acceptanceCriteria: ['refundedCents present'],
            inspectedVersionIds: [p.ordersV1],
            gapEvidence: 'No refunds in 1.0.0.',
            targetEnvironment: 'staging',
            dataClassification: 'internal',
            blockedTaskIds: [blocked.id],
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await act(alice, cr.id, cr.version, 'triage', 'looking').expect(200);
  return cr.id;
}
/** Alice (provider) asks; returns the question's decision id. */
async function ask(id: string, question: string) {
  await act(alice, id, (await get(id)).version, 'clarify', question).expect(200);
  return (await view(dave, id)).decisionId;
}
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;
async function suspend(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away for a while' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back on the team' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
const setRole = (userId: string, role: string) =>
  db.su.query(`UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
    role,
  ]);
const assignments = async (requestId: string) =>
  (
    await db.su.query<{ assignee_id: string; kind: string }>(
      `SELECT assignee_id, kind FROM capability_question_assignments WHERE request_id = $1 ORDER BY created_at, id`,
      [requestId],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'handoff-tenant');
  bobTenant = await createTenant(bob, 'handoff-other');
  for (const who of [dave, carol]) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.carol = await me(carol);
  ids.bob = await me(bob);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('handing off a provider question (ADR-0125)', () => {
  it('the requester hands it to a teammate: only the teammate can answer, the requester stays the requester, and a later question starts with the requester', async () => {
    const id = await request('Handed question');
    const q1 = await ask(id, 'Which currency should totals use?');
    const before = await view(dave, id);
    expect(before).toMatchObject({
      decisionId: q1,
      text: 'Which currency should totals use?',
      assignee: { userId: ids.dave },
      requestedBy: { userId: ids.dave },
      stranded: null,
      assignments: [],
      you: { mayAnswer: true, mayHandOff: true, mayRecover: false },
    });
    // The provider decision maker is never offered; the holder neither.
    expect(before.eligibleAssignees.map((x) => x.userId)).toEqual([ids.carol]);
    // Other people see the question but may not act on it.
    expect((await view(carol, id)).you).toEqual({
      mayAnswer: false,
      mayHandOff: false,
      mayRecover: false,
    });
    expect((await view(carol, id)).eligibleAssignees).toEqual([]);

    const v = (await get(id)).version;
    const res = await assign(dave, id, v, q1, ids.carol, 'On leave until Monday').expect(200);
    expect(res.headers.etag).toBe(`"${v + 1}"`);
    const after = CapabilityQuestion.parse(res.body);
    expect(after).toMatchObject({
      requestVersion: v + 1,
      decisionId: q1,
      assignee: { userId: ids.carol },
      requestedBy: { userId: ids.dave },
      assignments: [
        {
          kind: 'handoff',
          assignee: { userId: ids.carol },
          from: { userId: ids.dave },
          assignedBy: { userId: ids.dave },
          reason: 'On leave until Monday',
          requestVersion: v,
        },
      ],
    });
    expect((await get(id)).requestedBy).toBe(ids.dave);
    // My Work follows the holder.
    expect(await questionFor(dave, id)).toEqual([]);
    const [item] = await questionFor(carol, id);
    expect(item).toMatchObject({
      actor: { type: 'you' },
      link: { anchor: 'answer' },
      question: {
        decisionId: q1,
        requestedBy: ids.dave,
        assignment: { kind: 'handoff', assignedBy: ids.dave, from: ids.dave },
      },
    });
    expect(item!.detail).toContain('It was handed to you');
    expect(await questionFor(alice, id)).toEqual([]);
    // The version moved: an answer read before the handoff is refused.
    await act(dave, id, v, 'clarified', 'EUR').expect(412);
    // Only the holder answers.
    await act(dave, id, v + 1, 'clarified', 'EUR').expect(403);
    await act(alice, id, v + 1, 'clarified', 'EUR').expect(403);
    expect(
      (await expectQueueParity(api, db, tenant, native.publicUrl)).capability_question,
    ).toBeGreaterThan(0);
    await act(carol, id, v + 1, 'clarified', 'EUR, rounded half up').expect(200);
    const answered = await get(id);
    expect(answered.state).toBe('triage');
    expect(answered.decisions.at(-1)).toMatchObject({ kind: 'clarified', actorId: ids.carol });
    expect(await questionFor(carol, id)).toEqual([]);
    await alice.get(`/v1/capability-requests/${id}/question`, h).expect(404);

    // A later question gets its own assignment: the requester holds it again.
    const q2 = await ask(id, 'And for partial refunds?');
    expect(q2).not.toBe(q1);
    expect(await view(dave, id)).toMatchObject({ assignee: { userId: ids.dave }, assignments: [] });
    expect(await questionFor(dave, id)).toHaveLength(1);
    expect(await questionFor(carol, id)).toEqual([]);
    await act(carol, id, (await get(id)).version, 'clarified', 'Not mine').expect(403);
    // The old question cannot be handed on.
    await assign(dave, id, (await get(id)).version, q1, ids.carol)
      .expect(409)
      .expect((r) => expect(r.body.code).toBe('question_not_current'));
  });

  it('refuses an ineligible recipient, a stale question or version, and anyone but the holder', async () => {
    const id = await request('Refused handoffs');
    const q = await ask(id, 'Which fields?');
    const v = (await get(id)).version;
    const ineligible = async (assigneeId: string) =>
      (await assign(dave, id, v, q, assigneeId).expect(409)).body.code;
    // The provider decision maker, someone of another tenant, a stranger, the holder.
    expect(await ineligible(ids.alice)).toBe('question_assignee_ineligible');
    for (const server of [dave, migrated.get(dave)!]) {
      const denied = await server
        .post(
          `/v1/capability-requests/${id}/question/assignment`,
          { decisionId: q, assigneeId: ids.alice.toUpperCase(), reason: 'Eligibility check' },
          ifm(v),
        )
        .expect(409);
      expect(denied.body.code).toBe('question_assignee_ineligible');
    }
    expect(await ineligible(ids.bob)).toBe('question_assignee_ineligible');
    expect(await ineligible(randomUUID())).toBe('question_assignee_ineligible');
    expect(await ineligible(ids.dave)).toBe('question_assignee_ineligible');
    // A teammate whose role cannot write the catalog.
    await setRole(ids.carol, 'auditor');
    try {
      expect(await ineligible(ids.carol)).toBe('question_assignee_ineligible');
    } finally {
      await setRole(ids.carol, 'member');
    }
    // A stale or foreign question id, and a stale version.
    expect((await assign(dave, id, v, randomUUID(), ids.carol).expect(409)).body.code).toBe(
      'question_not_current',
    );
    await assign(dave, id, v - 1, q, ids.carol).expect(412);
    // Not the holder: another member, and an owner while the holder can answer.
    await assign(carol, id, v, q, ids.carol).expect(403);
    await assign(alice, id, v, q, ids.carol).expect(403);
    // Body validation.
    await migrated
      .get(dave)!
      .post(
        `/v1/capability-requests/${id}/question/assignment`,
        { decisionId: q, assigneeId: ids.carol, reason: 'x', extra: true },
        ifm(v),
      )
      .expect(400);
    await migrated
      .get(dave)!
      .post(
        `/v1/capability-requests/${id}/question/assignment`,
        { decisionId: q, assigneeId: ids.carol, reason: 'x' },
        h,
      )
      .expect(428);
    // Nothing was recorded, and the version did not move.
    expect(await assignments(id)).toEqual([]);
    expect((await get(id)).version).toBe(v);
    // A request not waiting on a question.
    await act(dave, id, v, 'clarified', 'refundedCents').expect(200);
    expect(
      (await assign(dave, id, (await get(id)).version, q, ids.carol).expect(409)).body.code,
    ).toBe('conflict');
  });

  it('the delegate answers for the consumer side and so never makes provider decisions (CAP-010)', async () => {
    const id = await request('Delegate separation');
    const q = await ask(id, 'Is staging enough?');
    await assign(dave, id, (await get(id)).version, q, ids.carol).expect(200);
    await setRole(ids.carol, 'admin');
    try {
      // As an admin carol could otherwise make provider decisions.
      await act(carol, id, (await get(id)).version, 'clarified', 'Yes').expect(200);
      const r = await act(carol, id, (await get(id)).version, 'accept', 'Looks fine');
      expect(r.status).toBe(403);
      expect(r.body.detail).toContain('CAP-010');
      // A later question: carol made no provider decision, so she may still be handed it;
      // alice, who asked, may not.
      const q2 = await ask(id, 'One more thing?');
      expect((await view(dave, id)).eligibleAssignees.map((x) => x.userId)).toEqual([ids.carol]);
      expect(q2).not.toBe(q);
    } finally {
      await setRole(ids.carol, 'member');
    }
  });

  it('a handoff racing an answer: exactly one takes effect', async () => {
    const id = await request('Handoff races answer');
    const q = await ask(id, 'Currency?');
    const v = (await get(id)).version;
    const [handoff, answer] = await Promise.all([
      assign(dave, id, v, q, ids.carol),
      act(dave, id, v, 'clarified', 'EUR'),
    ]);
    const statuses = [handoff.status, answer.status].sort();
    expect(statuses[0]).toBe(200);
    // The loser is refused as stale or conflicting; once the handoff has committed, dave's answer
    // may instead be refused because he no longer holds the question (403). Both are correct.
    expect(handoff.status === 200 ? [403, 409, 412] : [409, 412]).toContain(statuses[1]);
    const after = await get(id);
    expect(after.version).toBe(v + 1);
    if (handoff.status === 200) {
      expect(after.state).toBe('needs_clarification');
      expect(await assignments(id)).toEqual([{ assignee_id: ids.carol, kind: 'handoff' }]);
      expect(after.decisions.some((d) => d.kind === 'clarified')).toBe(false);
      expect(await questionFor(carol, id)).toHaveLength(1);
    } else {
      expect(after.state).toBe('triage');
      expect(await assignments(id)).toEqual([]);
      expect(await questionFor(carol, id)).toEqual([]);
    }
  });

  it('a handoff racing a cancellation, and two racing handoffs: exactly one takes effect', async () => {
    const id = await request('Handoff races cancel');
    const q = await ask(id, 'Still needed?');
    const v = (await get(id)).version;
    const [handoff, cancel] = await Promise.all([
      assign(dave, id, v, q, ids.carol),
      act(alice, id, v, 'cancel', 'Not needed'),
    ]);
    expect([handoff.status, cancel.status].sort()[0]).toBe(200);
    expect([409, 412]).toContain([handoff.status, cancel.status].sort()[1]);
    const after = await get(id);
    expect(after.state).toBe(handoff.status === 200 ? 'needs_clarification' : 'cancelled');
    expect((await assignments(id)).length).toBe(handoff.status === 200 ? 1 : 0);

    const id2 = await request('Two handoffs');
    const q2 = await ask(id2, 'Who owns this?');
    const v2 = (await get(id2)).version;
    // The holder hands it twice at once (two tabs): one assignment per request version.
    const both = await Promise.all([
      assign(dave, id2, v2, q2, ids.carol, 'first'),
      assign(dave, id2, v2, q2, ids.carol, 'second'),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 412]);
    expect(await assignments(id2)).toHaveLength(1);
  });

  it('an owner recovers the question of a suspended requester; reinstatement does not reclaim it', async () => {
    const id = await request('Recovered question');
    const q = await ask(id, 'Which fields exactly?');
    // While the requester can answer, no owner recovery.
    await assign(alice, id, (await get(id)).version, q, ids.carol).expect(403);
    await suspend(ids.dave);
    try {
      const stranded = await view(alice, id);
      expect(stranded).toMatchObject({
        assignee: { userId: ids.dave },
        stranded: 'suspended',
        you: { mayAnswer: false, mayHandOff: false, mayRecover: true },
      });
      // Not the suspended holder, not the owner who asked as the provider.
      expect(stranded.eligibleAssignees.map((x) => x.userId)).toEqual([ids.carol]);
      expect((await view(carol, id)).you.mayRecover).toBe(false);
      // A member cannot recover it, and nobody is handed it automatically.
      await assign(carol, id, (await get(id)).version, q, ids.carol).expect(403);
      expect(await questionFor(carol, id)).toEqual([]);
      expect(await questionFor(alice, id)).toEqual([]);
      // Not to the provider decision maker, even by an owner.
      expect(
        (await assign(alice, id, (await get(id)).version, q, ids.alice).expect(409)).body.code,
      ).toBe('question_assignee_ineligible');
      const rec = CapabilityQuestion.parse(
        (await assign(alice, id, (await get(id)).version, q, ids.carol, 'Dave is away').expect(200))
          .body,
      );
      expect(rec.assignments).toMatchObject([
        {
          kind: 'recovery',
          assignee: { userId: ids.carol },
          from: { userId: ids.dave },
          assignedBy: { userId: ids.alice },
        },
      ]);
      expect(rec.stranded).toBeNull();
      expect(await questionFor(carol, id)).toHaveLength(1);
      // The owner who recovered it does not answer it.
      await act(alice, id, (await get(id)).version, 'clarified', 'for dave').expect(403);
    } finally {
      await reinstate(ids.dave);
    }
    // Back: dave sees nothing and may not answer; carol still holds it.
    expect(await questionFor(dave, id)).toEqual([]);
    expect(await questionFor(carol, id)).toHaveLength(1);
    expect((await view(dave, id)).you).toEqual({
      mayAnswer: false,
      mayHandOff: false,
      mayRecover: false,
    });
    await act(dave, id, (await get(id)).version, 'clarified', 'mine').expect(403);
    expect(
      (await expectQueueParity(api, db, tenant, native.publicUrl)).capability_question,
    ).toBeGreaterThan(0);
    // Carol may hand it back.
    await assign(carol, id, (await get(id)).version, q, ids.dave, 'He is back').expect(200);
    expect(await questionFor(dave, id)).toHaveLength(1);
    expect(await questionFor(carol, id)).toEqual([]);
    await act(dave, id, (await get(id)).version, 'clarified', 'refundedCents').expect(200);
  });

  it('a delegate who stops being able to answer is recoverable too', async () => {
    const id = await request('Demoted delegate');
    const q = await ask(id, 'Totals or lines?');
    await assign(dave, id, (await get(id)).version, q, ids.carol).expect(200);
    await setRole(ids.carol, 'auditor');
    try {
      expect(await questionFor(carol, id)).toEqual([]);
      expect(await view(alice, id)).toMatchObject({
        assignee: { userId: ids.carol },
        stranded: 'role_cannot_answer',
        you: { mayRecover: true },
      });
      await assign(alice, id, (await get(id)).version, q, ids.dave, 'Back to dave').expect(200);
      expect(await questionFor(dave, id)).toHaveLength(1);
    } finally {
      await setRole(ids.carol, 'member');
    }
    expect(await questionFor(carol, id)).toEqual([]);
  });

  it('the database refuses an assignment that is not the open question at that version', async () => {
    const id = await request('Database guard');
    const q = await ask(id, 'Guarded?');
    const v = (await get(id)).version;
    const insert = (version: number, decision: string) =>
      db.su.query(
        `INSERT INTO capability_question_assignments
           (tenant_id, company_id, request_id, decision_id, request_version, assignee_id, previous_assignee_id, assigned_by, kind, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'handoff', 'direct')`,
        [tenant, p.company, id, decision, version, ids.carol, ids.dave],
      );
    await expect(insert(v - 1, q)).rejects.toThrow(/only the open question/);
    const first = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM capability_decisions WHERE request_id = $1 ORDER BY created_at LIMIT 1`,
        [id],
      )
    ).rows[0]!.id;
    await expect(insert(v, first)).rejects.toThrow(/only the open question/);
    // A non-member of the tenant cannot be named (composite membership FK).
    await expect(
      db.su.query(
        `INSERT INTO capability_question_assignments
           (tenant_id, company_id, request_id, decision_id, request_version, assignee_id, previous_assignee_id, assigned_by, kind, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'handoff', 'direct')`,
        [tenant, p.company, id, q, v, ids.bob, ids.dave],
      ),
    ).rejects.toThrow(/foreign key/);
    // Assignments are append-only: nobody rewrites one.
    await assign(dave, id, v, q, ids.carol).expect(200);
    await expect(
      db.su.query(`UPDATE capability_question_assignments SET reason = 'x' WHERE request_id = $1`, [
        id,
      ]),
    ).rejects.toThrow();
  });

  it('another tenant: 404 on the question and its handoff, and nothing in its queue', async () => {
    const id = await request('Isolated handoff');
    const q = await ask(id, 'Isolated?');
    const bh = { 'X-Tenant-Id': tenant };
    await migrated.get(bob)!.get(`/v1/capability-requests/${id}/question`, bh).expect(404);
    await migrated
      .get(bob)!
      .post(
        `/v1/capability-requests/${id}/question/assignment`,
        { decisionId: q, assigneeId: ids.bob, reason: 'mine' },
        { ...bh, 'If-Match': `"${(await get(id)).version}"` },
      )
      .expect(404);
    // Under bob's own tenant the request does not exist.
    await bob
      .get(`/v1/capability-requests/${id}/question`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    expect((await queue(bob, bobTenant)).some((i) => i.record.id === id)).toBe(false);
    expect(await assignments(id)).toEqual([]);
  });
});
