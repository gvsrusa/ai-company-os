import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  RequirementTrace,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Per-criterion assessments on acceptance receipts (ADR-0105). Real PostgreSQL, Keycloak tokens
 * and Temporal; what only a run or GitHub produces (run outcome, model route, evidence, a pull
 * request and its CI refresh) is arranged directly; every acceptance under test goes through the
 * public API. A rejected acceptance writes no transition, receipt, assessment or quality sample.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let agent: Agent;
let foreignEvidence: string;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sha = (c: string) => c.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const CRITERIA = ['Totals match', 'Totals match', 'Export is documented'];

const detail = async (id: string) => {
  const path = `/v1/tasks/${id}`;
  const [migrated, original] = await Promise.all(
    [nativeAlice, alice].map((api) => api.get(path, h).expect(200)),
  );
  expect(migrated.headers.etag).toBe(original.headers.etag);
  expect(migrated.body).toEqual(original.body);
  return TaskDetail.parse(migrated.body);
};

/** A task with three criteria (two worded identically) in review after one succeeded run. */
async function reviewed(title: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: CRITERIA },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .at(native.publicUrl)
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const run = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${t.id}/runs`,
          { agentId: agent.id },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  await db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [run.id],
  );
  // The model route the review outcome samples (routing quality), so a sample would be written.
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     VALUES ($1,$2,$3,100,'MODEL_COMPLETED',$4)`,
    [tenant, p.company, run.id, JSON.stringify({ route: 'ollama:qwen3:4b' })],
  );
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return { task: t, run, version: (await detail(t.id)).task.version };
}
async function evidence(subjectType: string, subjectId: string, c: string, t = tenant) {
  const company =
    t === tenant
      ? p.company
      : (await db.su.query<{ id: string }>('SELECT id FROM companies WHERE tenant_id = $1', [t]))
          .rows[0]!.id;
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,$3,$4,'ci_check','github','https://github.com/acme/insights/actions/runs/7',$5,'{"conclusion":"success"}',$6) RETURNING id`,
    [t, company, subjectType, subjectId, digest(c), ids.alice],
  );
  return r.rows[0]!.id;
}
async function pullRequest(taskId: string, runId: string, head: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, checks_head_sha, checks_completeness, observed_at)
     VALUES ($1,$2,$3,$4,$5,41,'https://github.com/acme/insights/pull/41','work',$6,'main',$7,'open','success',$6,'complete',now()) RETURNING id`,
    [tenant, p.company, ids.repo, taskId, runId, head, sha('f')],
  );
  return r.rows[0]!.id;
}
const accept = (
  taskId: string,
  version: number,
  body: Record<string, unknown>,
  who: ApiClient = dave,
) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', ...body },
      ifm(version),
    );
const supported = (position: number, evidenceIds: string[]) => ({
  position,
  criterion: CRITERIA[position],
  assessment: 'supported',
  evidenceIds,
});
const unassessed = (position: number) => ({
  position,
  criterion: CRITERIA[position],
  assessment: 'unassessed',
});
/** Everything an acceptance writes, for the task and its run. */
async function written(taskId: string, runId: string) {
  const q = async (sql: string, v: string) =>
    Number((await db.su.query<{ n: string }>(sql, [v])).rows[0]!.n);
  return {
    state: (await detail(taskId)).task.state,
    transitions: await q(
      `SELECT count(*) AS n FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
      taskId,
    ),
    receipts: await q(
      'SELECT count(*) AS n FROM task_acceptance_receipts WHERE task_id = $1',
      taskId,
    ),
    citations: await q(
      `SELECT count(*) AS n FROM task_transition_evidence te JOIN task_transitions t ON t.id = te.transition_id
        WHERE te.task_id = $1 AND t.to_state = 'accepted'`,
      taskId,
    ),
    assessments: await q(
      'SELECT count(*) AS n FROM task_acceptance_criterion_assessments WHERE task_id = $1',
      taskId,
    ),
    samples: await q('SELECT count(*) AS n FROM model_quality_stats WHERE run_id = $1', runId),
  };
}
const untouched = (taskId: string, runId: string) =>
  written(taskId, runId).then((w) =>
    expect(w).toEqual({
      state: 'in_review',
      transitions: 0,
      receipts: 0,
      citations: 0,
      assessments: 0,
      samples: 0,
    }),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-criteria-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'criteria-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  agent = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'builder',
            name: 'Builder',
            roleTitle: 'Engineer',
            instructions: 'Build it.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/insights' },
        h,
      )
      .expect(201)
  ).body.id;

  // Evidence that exists, but in another tenant.
  const other = await createTenant(bob, 'criteria-other');
  const bh = { 'X-Tenant-Id': other };
  const company = (
    await bob
      .post(`/v1/tenants/${other}/companies`, { slug: 'other', name: 'Other' }, bh)
      .expect(201)
  ).body.id as string;
  const project = (
    await bob
      .post(`/v1/companies/${company}/projects`, { slug: 'theirs', name: 'Theirs' }, bh)
      .expect(201)
  ).body.id as string;
  const theirTask = (
    await bob.post(`/v1/projects/${project}/tasks`, { title: 'Theirs' }, bh).expect(201)
  ).body.id as string;
  foreignEvidence = await evidence('task', theirTask, '9', other);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('recording which evidence supports each criterion (ADR-0105)', () => {
  it('binds identically worded criteria by position, keeps an unassessed one, and survives a CI refresh', async () => {
    const { task: t, run, version } = await reviewed('Two identical criteria');
    const pr = await pullRequest(t.id, run.id, sha('a'));
    const onPr = await evidence('pull_request', pr, 'b');
    const onRun = await evidence('run', run.id, 'c');
    await accept(t.id, version, {
      reviewedRunId: run.id,
      evidenceIds: [onPr, onRun],
      criterionAssessments: [supported(0, [onPr]), supported(1, [onRun]), unassessed(2)],
    }).expect(200);

    const before = (await detail(t.id)).acceptance!;
    expect(before.criterionAssessments).toEqual([
      { position: 0, criterion: 'Totals match', assessment: 'supported', evidenceIds: [onPr] },
      { position: 1, criterion: 'Totals match', assessment: 'supported', evidenceIds: [onRun] },
      { position: 2, criterion: 'Export is documented', assessment: 'unassessed', evidenceIds: [] },
    ]);
    // Round 11's task-level count is unchanged: the acceptance cited two records.
    expect(before.evidence.map((e) => e.evidenceId).sort()).toEqual([onPr, onRun].sort());
    expect((await written(t.id, run.id)).samples).toBe(1);

    const req = (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/requirements`, { statement: 'Totals' }, h)
        .expect(201)
    ).body.id as string;
    await alice
      .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: t.id }, h)
      .expect(201);
    const trace = async () =>
      RequirementTrace.parse(
        (await carol.get(`/v1/requirements/${req}/trace`, h).expect(200)).body,
      );
    const tr = await trace();
    expect(tr.tasks[0]!.acceptance).toMatchObject({
      citation: 'cited',
      criterionAssessments: before.criterionAssessments,
    });
    expect(tr.acceptanceCitations).toMatchObject({
      acceptedTasks: 1,
      acceptedWithCitedEvidence: 1,
    });

    // CI refresh: a new head, failing checks and a newer evidence record on the same PR.
    await db.su.query(
      `UPDATE pull_requests SET head_sha = $2, checks_status = 'failure', checks_head_sha = $2 WHERE id = $1`,
      [pr, sha('d')],
    );
    await evidence('pull_request', pr, 'e');
    expect((await detail(t.id)).acceptance).toEqual(before);
    expect((await trace()).tasks[0]!.acceptance).toEqual(tr.tasks[0]!.acceptance);
  });

  it('lets one observation support several criteria', async () => {
    const { task: t, run, version } = await reviewed('One record, several criteria');
    const ev = await evidence('run', run.id, '1');
    await accept(t.id, version, {
      evidenceIds: [ev],
      criterionAssessments: [supported(0, [ev]), supported(1, [ev]), supported(2, [ev])],
    }).expect(200);
    expect(
      (await detail(t.id)).acceptance!.criterionAssessments!.map((a) => a.evidenceIds),
    ).toEqual([[ev], [ev], [ev]]);
  });

  it('records no assessment when none is given, and says so for workflow and historical receipts', async () => {
    const { task: t, run, version } = await reviewed('No assessment');
    const ev = await evidence('run', run.id, '2');
    await accept(t.id, version, { evidenceIds: [ev] }).expect(200);
    expect((await detail(t.id)).acceptance!.criterionAssessments).toBeNull();

    // An acceptance an older release recorded (no receipt).
    const old = await reviewed('Historical');
    await db.su.query('BEGIN');
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [old.task.id]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'old',$5)`,
      [tenant, p.company, old.task.id, ids.alice, randomUUID()],
    );
    await db.su.query('COMMIT');
    expect((await detail(old.task.id)).acceptance).toMatchObject({
      kind: 'historical',
      criterionAssessments: null,
    });
  });
});

describe('rejections leave the transition, receipt and quality sample unwritten (negative)', () => {
  it('refuses evidence from another tenant', async () => {
    const { task: t, run, version } = await reviewed('Foreign tenant citation');
    const own = await evidence('run', run.id, '3');
    const r = await accept(t.id, version, {
      reviewedRunId: run.id,
      evidenceIds: [own],
      criterionAssessments: [supported(0, [foreignEvidence]), unassessed(1), unassessed(2)],
    }).expect(400);
    expect(r.body.code).toBe('validation_failed');
    expect(r.body.errors).toEqual([
      expect.objectContaining({ path: 'criterionAssessments.0.evidenceIds.0' }),
    ]);
    await untouched(t.id, run.id);
  });

  it("refuses a citation of another task's receipt", async () => {
    const first = await reviewed('Earlier receipt');
    const theirs = await evidence('run', first.run.id, '4');
    await accept(first.task.id, first.version, { evidenceIds: [theirs] }).expect(200);
    const { task: t, run, version } = await reviewed('Borrows a citation');
    const own = await evidence('run', run.id, '5');
    const r = await accept(t.id, version, {
      reviewedRunId: run.id,
      evidenceIds: [own],
      criterionAssessments: [supported(0, [own]), supported(1, [theirs]), unassessed(2)],
    }).expect(400);
    expect(r.body.errors).toEqual([
      expect.objectContaining({ path: 'criterionAssessments.1.evidenceIds.0' }),
    ]);
    await untouched(t.id, run.id);
  });

  it('refuses an out-of-range criterion, a changed text, a duplicate, a partial list and evidence on an unassessed one', async () => {
    const { task: t, run, version } = await reviewed('Malformed assessments');
    const own = await evidence('run', run.id, '6');
    const cases: [unknown[], string][] = [
      [
        [
          supported(0, [own]),
          unassessed(1),
          unassessed(2),
          { position: 3, criterion: 'Extra', assessment: 'unassessed' },
        ],
        'criterionAssessments.3.position',
      ],
      [
        [{ ...supported(0, [own]), criterion: 'Totals match!' }, unassessed(1), unassessed(2)],
        'criterionAssessments.0.criterion',
      ],
      [[supported(0, [own]), unassessed(0), unassessed(2)], 'criterionAssessments.1.position'],
      [[supported(0, [own]), unassessed(1)], 'criterionAssessments'],
      [
        [supported(0, [own]), { ...unassessed(1), evidenceIds: [own] }, unassessed(2)],
        'criterionAssessments.1.evidenceIds',
      ],
      [[supported(0, []), unassessed(1), unassessed(2)], 'criterionAssessments.0.evidenceIds'],
    ];
    for (const [criterionAssessments, path] of cases) {
      const r = await accept(t.id, version, {
        evidenceIds: [own],
        criterionAssessments,
      }).expect(400);
      expect(r.body.errors).toEqual([expect.objectContaining({ path })]);
    }
    // Assessments only belong to an acceptance.
    const rework = await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'again', criterionAssessments: [unassessed(0)] },
        ifm(version),
      )
      .expect(400);
    expect(rework.body.errors).toEqual([expect.objectContaining({ path: 'criterionAssessments' })]);
    await untouched(t.id, run.id);
  });

  it('refuses a stale task version with 412', async () => {
    const { task: t, run, version } = await reviewed('Stale version');
    const own = await evidence('run', run.id, '7');
    const r = await accept(t.id, version - 1, {
      evidenceIds: [own],
      criterionAssessments: [supported(0, [own]), unassessed(1), unassessed(2)],
    }).expect(412);
    expect(r.body.code).toBe('precondition_failed');
    await untouched(t.id, run.id);
  });

  it('refuses a reviewer who may not accept: an auditor, and the creator while another may review', async () => {
    const { task: t, run, version } = await reviewed('Unauthorized reviewer');
    const own = await evidence('run', run.id, '8');
    const body = {
      evidenceIds: [own],
      criterionAssessments: [supported(0, [own]), unassessed(1), unassessed(2)],
    };
    expect((await accept(t.id, version, body, carol).expect(403)).body.code).toBe('forbidden');
    expect((await accept(t.id, version, body, alice).expect(403)).body.code).toBe('forbidden');
    await untouched(t.id, run.id);
  });

  it('cannot be rewritten: assessments are immutable rows', async () => {
    const r = await db.su
      .query(`UPDATE task_acceptance_criterion_assessments SET assessment = 'unassessed'`)
      .then(
        () => null,
        (e: Error) => e.message,
      );
    expect(r).toMatch(/immutable|cannot/i);
  });
});
