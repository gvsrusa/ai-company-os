import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangesPage,
  InvitationCreated,
  Requirement,
  RequirementSupersedeResult,
  RequirementTrace,
  Task,
  TaskDetail,
  TaskFollowUp,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0131: creating a follow-up task on an agreed successor appears in the company "Changes
 * since" feed as one entry, read from the immutable `task_follow_ups` row (its identity and
 * creation time), grouped under the new task and naming the original task, the successor and its
 * predecessor, and the person who created it. Task creation only: acceptance and cited evidence
 * stay with the original task. Uses the feed's window, project filter and `(at, source type, id)`
 * paging. Real Keycloak users and PostgreSQL with RLS; review state is arranged directly, the
 * acceptance and the follow-ups go through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner: creates the follow-ups
let dave: ApiClient; // member: reviews, and reads the feed
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let aliceId: string;
const since = new Date(Date.now() - 60_000).toISOString();
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
type Req = ReturnType<typeof Requirement.parse>;

const requirement = async (statement: string, project = p.commerceProject) =>
  Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement }, h).expect(201)).body,
  );
const agree = async (r: { id: string; version: number }) =>
  Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
const traceOf = async (id: string, as: ApiClient = alice) =>
  RequirementTrace.parse((await as.get(`/v1/requirements/${id}/trace`, h).expect(200)).body);
async function replace(id: string, statement: string) {
  const cur = (await traceOf(id)).requirement;
  return RequirementSupersedeResult.parse(
    (
      await alice
        .post(
          `/v1/requirements/${id}/supersede`,
          { kind: 'replace', reason: 'Scope changed', statement },
          ifm(cur.version),
        )
        .expect(200)
    ).body,
  ).successor!;
}
const newTask = async (title: string, project = p.commerceProject, extra = {}) =>
  Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title, ...extra }, h).expect(201)).body,
  );
const link = (req: string, task: string) =>
  alice
    .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: task }, h)
    .expect(201);
/** Sets a task's state directly (what only a run produces). */
async function force(taskId: string, state: string) {
  await db.su.query(`SET session_replication_role = replica`);
  try {
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
  } finally {
    await db.su.query(`SET session_replication_role = DEFAULT`);
  }
}
/** A task accepted through the public API, with cited evidence and an assessed criterion. */
async function acceptedTask(title: string, project = p.commerceProject) {
  const t = await newTask(title, project, { acceptanceCriteria: ['Totals are shown'] });
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [t.id]);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  const version = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
    .version;
  const ev = (
    await db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, content_sha256, summary, verifier_id)
       VALUES ($1,$2,'task',$3,'ci_check','github',$4,'{"conclusion":"success"}',$5) RETURNING id`,
      [tenant, p.company, t.id, `sha256:${'b'.repeat(64)}`, aliceId],
    )
  ).rows[0]!.id;
  await dave
    .post(
      `/v1/tasks/${t.id}/transitions`,
      {
        to: 'accepted',
        reason: 'Looks right',
        evidenceIds: [ev],
        criterionAssessments: [
          {
            position: 0,
            criterion: 'Totals are shown',
            assessment: 'supported',
            evidenceIds: [ev],
          },
        ],
      },
      ifm(version),
    )
    .expect(200);
  return t;
}
const followUp = (
  succ: { id: string; version: number },
  body: Record<string, unknown>,
  key?: string,
) =>
  alice.post(`/v1/requirements/${succ.id}/follow-ups`, body, {
    ...ifm(succ.version),
    ...(key ? { 'Idempotency-Key': key } : {}),
  });
const url = (q: Record<string, string | string[]> = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
  return `/v1/companies/${p.company}/changes?${sp}`;
};
const changes = async (q: Record<string, string | string[]> = {}, as: ApiClient = dave) =>
  ChangesPage.parse((await as.at(native.publicUrl).get(url(q), h).expect(200)).body);
/** Every entry of one session, page by page. */
const walk = async (q: Record<string, string | string[]> = {}, limit = 100, as = dave) => {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await changes(
      { ...q, limit: String(limit), ...(cursor ? { cursor } : {}) },
      as,
    );
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};
const followUps = async (q: Record<string, string | string[]> = {}, limit = 100, as = dave) =>
  (await walk(q, limit, as)).filter((i) => i.source.type === 'task_follow_up');

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `test-follow-up-changes-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'follow-up-changes');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  aliceId = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  bobTenant = await createTenant(bob, 'follow-up-changes-other');
  await seedPortfolio(bob, bobTenant, 'other');
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('follow-up creation in "Changes since" (ADR-0131)', () => {
  let old: Req;
  let next: Req;
  let original: ReturnType<typeof Task.parse>;
  let created: ReturnType<typeof TaskFollowUp.parse>;
  let started: string;
  const ties: string[] = [];

  beforeAll(async () => {
    old = await agree(await requirement('Show order totals.'));
    original = await acceptedTask('Show totals');
    await link(old.id, original.id);
    // Started work linked to the predecessor before it is replaced.
    for (const title of ['Totals export', 'Tie one', 'Tie two', 'Tie three']) {
      const t = await newTask(title);
      await link(old.id, t.id);
      await force(t.id, 'running');
      if (title === 'Totals export') started = t.id;
      else ties.push(t.id);
    }
    next = await agree(await replace(old.id, 'Show order totals with tax.'));
  });

  it('a member sees one entry naming the original task, the new task, the successor and who created it', async () => {
    const key = randomUUID();
    const body = { predecessorTaskId: original.id, title: 'Show totals with tax' };
    created = TaskFollowUp.parse((await followUp(next, body, key).expect(201)).body);
    // The idempotent retry replays the same follow-up and adds no entry.
    const replay = TaskFollowUp.parse((await followUp(next, body, key).expect(201)).body);
    expect(replay.id).toBe(created.id);

    const mine = await followUps();
    expect(mine).toHaveLength(1);
    const row = (
      await db.su.query<{ created_at: Date }>(
        `SELECT created_at FROM task_follow_ups WHERE id = $1`,
        [created.id],
      )
    ).rows[0]!;
    expect(mine[0]).toEqual({
      source: { type: 'task_follow_up', id: created.id },
      kind: 'task_followed_up',
      at: row.created_at.toISOString(),
      actorType: 'human',
      actorId: aliceId,
      project: { id: p.commerceProject, name: expect.any(String) },
      counterpartProject: null,
      task: { id: created.taskId, title: 'Show totals with tax', state: 'proposed' },
      subject: { type: 'task', id: created.taskId, title: 'Show totals with tax' },
      detail: {
        kind: 'task_followed_up',
        follows: { id: original.id, title: 'Show totals' },
        successor: { id: next.id, key: next.key, version: next.version },
        predecessor: { id: old.id, key: old.key },
      },
      reviewedAt: null,
    });
    // The auditor reads the same entry.
    expect((await followUps({}, 100, carol)).map((i) => i.source.id)).toEqual([created.id]);
    // Task creation only: the successor has no accepted coverage; the original keeps its own.
    const succ = await traceOf(next.id, dave);
    expect(succ.criterionCoverage.acceptances).toBe(0);
    expect(succ.criterionCoverage.criteriaSupported).toBe(0);
    expect(succ.acceptanceCitations.acceptedTasks).toBe(0);
    expect((await traceOf(old.id, dave)).criterionCoverage.acceptances).toBe(1);
    // No acceptance entry is attributed to the new task.
    const all = await walk();
    expect(all.filter((i) => i.task?.id === created.taskId).map((i) => i.kind)).toEqual([
      'task_followed_up',
    ]);
  });

  it('titles are current display values', async () => {
    await db.su.query(`UPDATE tasks SET title = 'Show totals (renamed)' WHERE id = $1`, [
      original.id,
    ]);
    try {
      const [e] = await followUps();
      expect(e!.detail).toMatchObject({ follows: { title: 'Show totals (renamed)' } });
    } finally {
      await db.su.query(`UPDATE tasks SET title = 'Show totals' WHERE id = $1`, [original.id]);
    }
  });

  it('a creation that rolls back leaves no task, no follow-up and no entry', async () => {
    const tasksBefore = (
      await db.su.query(`SELECT count(*)::int AS n FROM tasks WHERE tenant_id = $1`, [tenant])
    ).rows[0].n;
    await db.su.query(`
      CREATE FUNCTION test_fail_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.event_type = 'RequirementTaskFollowedUp' THEN RAISE EXCEPTION 'test rollback'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_fail_follow_up BEFORE INSERT ON outbox_events
        FOR EACH ROW EXECUTE FUNCTION test_fail_follow_up();`);
    try {
      const res = await followUp(next, { predecessorTaskId: started, title: 'Export with tax' });
      expect(res.status).toBe(500);
    } finally {
      await db.su.query(`DROP TRIGGER test_fail_follow_up ON outbox_events;
                         DROP FUNCTION test_fail_follow_up();`);
    }
    expect(
      (await db.su.query(`SELECT count(*)::int AS n FROM tasks WHERE tenant_id = $1`, [tenant]))
        .rows[0].n,
    ).toBe(tasksBefore);
    expect(
      (
        await db.su.query(`SELECT 1 FROM task_follow_ups WHERE predecessor_task_id = $1`, [
          started.id,
        ])
      ).rows,
    ).toEqual([]);
    expect((await followUps()).map((i) => i.source.id)).toEqual([created.id]);
  });

  it('orders equal timestamps deterministically across page boundaries, without gaps', async () => {
    const made: string[] = [];
    for (const [i, id] of ties.entries()) {
      made.push(
        TaskFollowUp.parse(
          (
            await followUp(next, { predecessorTaskId: id, title: `Tie ${i + 1} with tax` }).expect(
              201,
            )
          ).body,
        ).id,
      );
    }
    const ids = [created.id, ...made];
    const at = new Date(Date.now() - 5_000).toISOString();
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(`UPDATE task_follow_ups SET created_at = $2 WHERE id = ANY($1::uuid[])`, [
        ids,
        at,
      ]);
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const full = await followUps();
    expect(full.map((i) => i.source.id).sort()).toEqual([...ids].sort());
    // Same instant: ordered by id within the source type.
    expect(full.map((i) => i.source.id)).toEqual([...ids].sort());
    expect(new Set(full.map((i) => i.at))).toEqual(new Set([new Date(at).toISOString()]));
    for (const limit of [1, 2, 3]) {
      const paged = await followUps({}, limit);
      expect(paged.map((i) => i.source.id)).toEqual(full.map((i) => i.source.id));
    }
    // The feed as a whole has no duplicates.
    const every = (await walk({}, 2)).map((i) => `${i.source.type}:${i.source.id}`);
    expect(new Set(every).size).toBe(every.length);
  });

  it('follows the project filter and the tenant', async () => {
    // A follow-up in the sibling project.
    const o = await agree(await requirement('Chart orders by week.', p.analyticsProject));
    const t = await acceptedTask('Weekly chart', p.analyticsProject);
    await link(o.id, t.id);
    const n = await agree(await replace(o.id, 'Chart orders by day.'));
    const sibling = TaskFollowUp.parse(
      (await followUp(n, { predecessorTaskId: t.id, title: 'Daily chart' }).expect(201)).body,
    );
    const commerce = (await followUps({ project: p.commerceProject })).map((i) => i.source.id);
    expect(commerce).not.toContain(sibling.id);
    expect(commerce).toContain(created.id);
    const analytics = await followUps({ project: p.analyticsProject });
    expect(analytics.map((i) => i.source.id)).toEqual([sibling.id]);
    expect(analytics[0]!.project.id).toBe(p.analyticsProject);
    expect((await followUps()).map((i) => i.source.id)).toContain(sibling.id);
    // Another tenant cannot read this company's feed, with either tenant header.
    await bob.at(native.publicUrl).get(url(), h).expect(404);
    await bob.at(native.publicUrl).get(url(), { 'X-Tenant-Id': bobTenant }).expect(404);
    // Its own feed shows none of these entries.
    const bobCompany = (
      await db.su.query<{ id: string }>(`SELECT id FROM companies WHERE tenant_id = $1`, [
        bobTenant,
      ])
    ).rows[0]!.id;
    const theirs = ChangesPage.parse(
      (
        await bob
          .at(native.publicUrl)
          .get(`/v1/companies/${bobCompany}/changes?${new URLSearchParams({ since })}`, {
            'X-Tenant-Id': bobTenant,
          })
          .expect(200)
      ).body,
    );
    expect(theirs.items.filter((i) => i.source.type === 'task_follow_up')).toEqual([]);
  });
});
