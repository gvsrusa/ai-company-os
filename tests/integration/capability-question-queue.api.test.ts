import { startNative, stopNative } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CapabilityRequest,
  InvitationCreated,
  MemberList,
  Task,
  WorkQueuePage,
} from '@aicos/contracts';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0117: a provider's question on a capability request is the requester's to answer (the
 * decision endpoint lets only `requested_by` record `clarified`), so it waits in the requester's
 * My Work as `capability_question`, with the latest question and both projects, linking to the
 * request's next-step form. Nobody else is given it: not the provider, not another member, not
 * an owner while the requester is suspended. Real PostgreSQL with RLS and Keycloak tokens; every
 * step goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner: the provider team's decision maker
let dave: ApiClient; // member: the requester
let carol: ApiClient; // member: another member of the requesting side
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
const act = (who: ApiClient, id: string, version: number, action: string, reason: string) =>
  who.post(`/v1/capability-requests/${id}/actions`, { action, reason }, ifm(version));
/** The latest decision into `needs_clarification`: the question the item stands for. */
const lastQuestion = async (requestId: string) =>
  (
    await db.su.query<{ id: string }>(
      `SELECT id FROM capability_decisions WHERE request_id = $1 AND to_state = 'needs_clarification'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [requestId],
    )
  ).rows[0]!.id;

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
  return { id: cr.id, blockedTask: blocked.id };
}
async function ask(id: string, question: string) {
  await act(alice, id, (await get(id)).version, 'clarify', question).expect(200);
  return lastQuestion(id);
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
const lookup = (userId: string, role: 'owner' | 'member', id: string, t = tenant) =>
  api.app.get(WorkQueueService).item({ tenantId: t, userId }, role, 'capability_question', id);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'question-tenant');
  bobTenant = await createTenant(bob, 'question-other');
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
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('unanswered provider questions in the requester’s My Work (ADR-0117)', () => {
  it('ask, answer, ask again: the requester sees exactly the current question; the provider and other members see none', async () => {
    const r = await request('Refund totals');
    const q1 = await ask(r.id, 'Which currency should totals use?');
    const [first] = await questionFor(dave, r.id);
    expect(await questionFor(dave, r.id)).toHaveLength(1);
    expect(first).toMatchObject({
      kind: 'capability_question',
      approvalKind: null,
      record: { type: 'capability_request', id: r.id, title: 'Refund totals' },
      actor: { type: 'you' },
      company: { id: p.company },
      project: { id: p.analyticsProject },
      runId: null,
      link: { resource: 'capability_request', id: r.id, tab: null, anchor: 'answer' },
      question: {
        decisionId: q1,
        text: 'Which currency should totals use?',
        askedBy: ids.alice,
        requesterProject: { id: p.analyticsProject, name: 'Analytics' },
        providerProject: { id: p.commerceProject, name: 'Commerce' },
      },
    });
    expect(first!.waitingSince).toBe(first!.question!.askedAt);
    expect(first!.detail).toContain('Only you can answer it');
    // The provider who asked, and another member, have no answer action.
    expect(await questionFor(alice, r.id)).toEqual([]);
    expect(await questionFor(carol, r.id)).toEqual([]);
    // The endpoint agrees: only the requester may answer.
    const v = (await get(r.id)).version;
    await act(alice, r.id, v, 'clarified', 'EUR').expect(403);
    await act(carol, r.id, v, 'clarified', 'EUR').expect(403);
    // The record lookup gives the list's own item.
    expect(await lookup(ids.dave, 'member', r.id)).toEqual(first);
    expect(await lookup(ids.alice, 'owner', r.id)).toBeNull();

    await act(dave, r.id, v, 'clarified', 'EUR, rounded half up').expect(200);
    expect(await questionFor(dave, r.id)).toEqual([]);

    const q2 = await ask(r.id, 'And for partial refunds?');
    expect(q2).not.toBe(q1);
    const now = await questionFor(dave, r.id);
    expect(now).toHaveLength(1);
    expect(now[0]!.question).toMatchObject({ decisionId: q2, text: 'And for partial refunds?' });
    expect(await questionFor(alice, r.id)).toEqual([]);

    // The dashboard names the requester, not their team.
    const dash = (await alice.get(`/v1/projects/${p.analyticsProject}/dashboard`, h).expect(200))
      .body as { blockers: { task: { id: string }; reasons: Record<string, unknown>[] }[] };
    const reason = dash.blockers
      .find((b) => b.task.id === r.blockedTask)!
      .reasons.find((x) => x.kind === 'capability_request');
    expect(reason).toMatchObject({
      owner: { type: 'user', userId: ids.dave },
      nextAction: 'The person who asked answers the provider team’s question.',
    });
    expect(
      (await expectQueueParity(api, db, tenant, native.publicUrl)).capability_question,
    ).toBeGreaterThan(0);
  });

  it('an answer racing a cancellation: only the winning decision takes effect', async () => {
    const r = await request('Racing answer');
    await ask(r.id, 'Is staging enough?');
    const v = (await get(r.id)).version;
    const [answer, cancel] = await Promise.all([
      act(dave, r.id, v, 'clarified', 'Yes, staging is enough'),
      act(alice, r.id, v, 'cancel', 'Not needed any more'),
    ]);
    const statuses = [answer.status, cancel.status].sort();
    expect(statuses[0]).toBe(200);
    expect([409, 412]).toContain(statuses[1]);
    const after = await get(r.id);
    expect(after.state).toBe(answer.status === 200 ? 'triage' : 'cancelled');
    const decided = (
      await db.su.query<{ kind: string }>(
        `SELECT kind FROM capability_decisions WHERE request_id = $1 AND kind IN ('clarified','cancelled')`,
        [r.id],
      )
    ).rows.map((x) => x.kind);
    expect(decided).toEqual([answer.status === 200 ? 'clarified' : 'cancelled']);
    // Either way the question is no longer waiting.
    expect(await questionFor(dave, r.id)).toEqual([]);
  });

  it('cancelling removes it', async () => {
    const r = await request('Cancelled request');
    await ask(r.id, 'Still needed?');
    expect(await questionFor(dave, r.id)).toHaveLength(1);
    await act(dave, r.id, (await get(r.id)).version, 'cancel', 'Found another way').expect(200);
    expect(await questionFor(dave, r.id)).toEqual([]);
  });

  it('a suspended requester’s question goes to nobody, and returns on reinstatement', async () => {
    const r = await request('Suspended requester');
    const q = await ask(r.id, 'Which fields exactly?');
    await suspend(ids.dave);
    try {
      // The owner is never handed answer authority, nor is another member.
      expect(await questionFor(alice, r.id)).toEqual([]);
      expect(await questionFor(carol, r.id)).toEqual([]);
      expect(await lookup(ids.alice, 'owner', r.id)).toBeNull();
      expect(await lookup(ids.dave, 'member', r.id)).toBeNull();
      // A suspended person reads nothing of the tenant (not even that it exists).
      await dave.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`).expect(404);
      await act(alice, r.id, (await get(r.id)).version, 'clarified', 'Answering for dave').expect(
        403,
      );
    } finally {
      await reinstate(ids.dave);
    }
    const back = await questionFor(dave, r.id);
    expect(back).toHaveLength(1);
    expect(back[0]!.question!.decisionId).toBe(q);
    // Stale version: the endpoint stays authoritative.
    const v = (await get(r.id)).version;
    await act(dave, r.id, v - 1, 'clarified', 'Too late').expect(412);
    await act(dave, r.id, v, 'clarified', 'refundedCents and currency').expect(200);
    expect(await questionFor(dave, r.id)).toEqual([]);
  });

  it('a member whose role cannot write the catalog is not offered it', async () => {
    const r = await request('Demoted requester');
    await ask(r.id, 'Who owns this?');
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      expect(await questionFor(dave, r.id)).toEqual([]);
      expect(await questionFor(alice, r.id)).toEqual([]);
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
    expect(await questionFor(dave, r.id)).toHaveLength(1);
  });

  it('another tenant: 404, never in its queue, and the lookup finds nothing', async () => {
    const r = await request('Isolated question');
    await ask(r.id, 'Isolated?');
    await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`).expect(404);
    expect((await queue(bob, bobTenant)).some((i) => i.record.id === r.id)).toBe(false);
    expect(await lookup(await me(bob), 'owner', r.id, bobTenant)).toBeNull();
  });
});
