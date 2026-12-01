import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  RequirementList,
  RequirementTrace,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Requirements accepted with reviewer-cited evidence (ADR-0099). The ADR-0030 trace status
 * (`verified`: any evidence on an accepted task) stays as it was; `acceptanceCitations` counts
 * only what the recorded human acceptance cited. Real PostgreSQL, Keycloak tokens and Temporal;
 * what only a run, GitHub or an older release produces (run outcomes, evidence, a pull request
 * and its CI refresh, workflow and historical acceptances) is arranged directly; every review
 * decision under test goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let carol: ApiClient; // auditor, reads
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sha = (c: string) => c.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;

async function task(title: string): Promise<Task> {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Totals match'] },
          h,
        )
        .expect(201)
    ).body,
  );
}
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);

/** Copies a run of the task as another, ended, attempt. */
async function cloneRun(runId: string, state: 'failed' | 'succeeded') {
  const cols = (
    await db.su.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'agent_runs' ORDER BY ordinal_position`,
    )
  ).rows.map((c) => c.column_name);
  const override: Record<string, string> = {
    id: 'gen_random_uuid()',
    workflow_id: `'agent-run-copy-' || gen_random_uuid()::text`,
    state: `'${state}'`,
    outcome: state === 'failed' ? `'failed'` : `'completed_unverified'`,
    ended_at: 'now()',
    failure_reason: state === 'failed' ? `'tests failed'` : 'NULL',
  };
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (${cols.join(', ')})
     SELECT ${cols.map((c) => override[c] ?? c).join(', ')} FROM agent_runs WHERE id = $1
     RETURNING id`,
    [runId],
  );
  return r.rows[0]!.id;
}

/** A task in review after one succeeded run. */
async function reviewed(title: string) {
  const t = await task(title);
  await alice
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
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return { task: t, run, version: (await detail(t.id)).task.version };
}
async function evidence(subjectType: string, subjectId: string, c = 'a') {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,$3,$4,'ci_check','github','https://github.com/acme/insights/actions/runs/7',$5,'{"conclusion":"success"}',$6) RETURNING id`,
    [tenant, p.company, subjectType, subjectId, digest(c), ids.alice],
  );
  return r.rows[0]!.id;
}
let prNumber = 0;
async function pullRequest(taskId: string, runId: string, head: string) {
  prNumber += 1;
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, checks_head_sha, checks_completeness, observed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open','success',$8,'complete',now()) RETURNING id`,
    [
      tenant,
      p.company,
      ids.repo,
      taskId,
      runId,
      prNumber,
      `https://github.com/acme/insights/pull/${prNumber}`,
      head,
      sha('f'),
    ],
  );
  return r.rows[0]!.id;
}
const accept = (taskId: string, version: number, body: Record<string, unknown>) =>
  dave.post(
    `/v1/tasks/${taskId}/transitions`,
    { to: 'accepted', reason: 'Totals match the ledger', ...body },
    ifm(version),
  );
async function requirement(statement: string, taskIds: string[]) {
  const id = (
    await alice
      .post(`/v1/projects/${p.analyticsProject}/requirements`, { statement }, h)
      .expect(201)
  ).body.id as string;
  for (const subjectId of taskIds)
    await alice
      .post(`/v1/requirements/${id}/links`, { subjectType: 'task', subjectId }, h)
      .expect(201);
  return id;
}
const trace = async (id: string, who = carol) =>
  RequirementTrace.parse(
    await compareApiRead(who.at(native.publicUrl), who, `/v1/requirements/${id}/trace`, h),
  );
const listed = async (id: string) =>
  RequirementList.parse(
    (await carol.get(`/v1/projects/${p.analyticsProject}/requirements`, h).expect(200)).body,
  ).items.find((r) => r.id === id)!;

/** An acceptance an older release or the workflow recorded, written as the database owner. */
async function acceptedOutsideReview(taskId: string, receipt: 'workflow' | 'historical') {
  const t = (
    await db.su.query<{ version: number; title: string }>(
      'SELECT version, title FROM tasks WHERE id = $1',
      [taskId],
    )
  ).rows[0]!;
  await db.su.query('BEGIN');
  try {
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [taskId]);
    const tr = await db.su.query<{ id: string }>(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'delivered',$5) RETURNING id`,
      [tenant, p.company, taskId, ids.alice, randomUUID()],
    );
    if (receipt === 'workflow')
      await db.su.query(
        `INSERT INTO task_acceptance_receipts (tenant_id, company_id, task_id, transition_id, source, task_version, task_title, acceptance_criteria, reviewer_id, review_basis, reason, reviewed_run_id, evidence_basis, pr_selection, task_description)
         VALUES ($1,$2,$3,$4,'capability_delivery',$5,$6,'["Totals match"]',$7,NULL,'delivered',NULL,'not_stated','not_stated',(SELECT description FROM tasks WHERE id = $3))`,
        [tenant, p.company, taskId, tr.rows[0]!.id, t.version, t.title, ids.alice],
      );
    await db.su.query('COMMIT');
  } catch (e) {
    await db.su.query('ROLLBACK');
    throw e;
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `test-cited-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cited-tenant');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'cited-other') };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

const none = {
  acceptedTasks: 0,
  acceptedWithCitedEvidence: 0,
  acceptedNoneCited: 0,
  acceptedNotStated: 0,
  acceptedByWorkflow: 0,
  acceptedHistorical: 0,
};

describe('accepted with reviewer-cited evidence (ADR-0099)', () => {
  it('evidence of a failed attempt keeps the trace verified, but nothing counts as cited', async () => {
    const { task: t, run, version } = await reviewed('Abandoned attempt evidence');
    const failed = await cloneRun(run.id, 'failed');
    await evidence('run', failed, 'b');
    await accept(t.id, version, { reviewedRunId: run.id, noEvidenceCited: true }).expect(200);
    const req = await requirement('Ledger totals', [t.id]);

    const tr = await trace(req);
    expect(tr.status).toBe('verified');
    expect(tr.tasks[0]).toMatchObject({ evidenceCount: 1 });
    expect(tr.acceptanceCitations).toEqual({ ...none, acceptedTasks: 1, acceptedNoneCited: 1 });
    expect(tr.tasks[0]!.acceptance).toMatchObject({
      citation: 'none_cited',
      citedEvidence: [],
      citedEvidenceIds: [],
      transitionId: (await detail(t.id)).acceptance!.transitionId,
    });
    // The project list derives the same counts and keeps the ADR-0030 status.
    const item = await listed(req);
    expect(item.trace).toBe('verified');
    expect(item.acceptanceCitations).toEqual(tr.acceptanceCitations);
  });

  it('a cited acceptance keeps its digest and observation time through a later CI refresh', async () => {
    const { task: t, run, version } = await reviewed('Cited head');
    const pr = await pullRequest(t.id, run.id, sha('a'));
    const cited = await evidence('pull_request', pr, 'c');
    await accept(t.id, version, { reviewedRunId: run.id, evidenceIds: [cited] }).expect(200);
    const req = await requirement('Cited totals', [t.id]);
    const observed = (
      await db.su.query<{ observed_at: Date }>(
        'SELECT observed_at FROM evidence_records WHERE id = $1',
        [cited],
      )
    ).rows[0]!.observed_at.toISOString();
    const before = await trace(req);
    expect(before.acceptanceCitations).toEqual({
      ...none,
      acceptedTasks: 1,
      acceptedWithCitedEvidence: 1,
    });
    expect(before.tasks[0]!.acceptance).toMatchObject({
      citation: 'cited',
      citedEvidenceIds: [cited],
      citedEvidence: [
        {
          evidenceId: cited,
          evidenceType: 'ci_check',
          origin: 'github',
          contentSha256: digest('c'),
          observedAt: observed,
        },
      ],
    });

    // CI refresh: a new head, failing checks and a new evidence record on the same PR.
    await db.su.query(
      `UPDATE pull_requests SET head_sha = $2, checks_status = 'failure', checks_head_sha = $2 WHERE id = $1`,
      [pr, sha('d')],
    );
    const later = await evidence('pull_request', pr, 'e');
    const after = await trace(req);
    expect(after.tasks[0]!.acceptance).toEqual(before.tasks[0]!.acceptance);
    expect(after.acceptanceCitations).toEqual(before.acceptanceCitations);
    expect(after.evidence.map((e) => e.id)).toContain(later);
  });

  it('counts each linked task by how it was accepted, the same in list and trace', async () => {
    const cited = await reviewed('Multi: cited');
    const ev = await evidence('task', cited.task.id, '1');
    await accept(cited.task.id, cited.version, { evidenceIds: [ev] }).expect(200);
    const noneCited = await reviewed('Multi: none cited');
    await accept(noneCited.task.id, noneCited.version, { noEvidenceCited: true }).expect(200);
    const notStated = await reviewed('Multi: not stated');
    // Evidence exists on the task, but the reviewer named none: not cited.
    await evidence('task', notStated.task.id, '2');
    await accept(notStated.task.id, notStated.version, {}).expect(200);
    const workflow = await reviewed('Multi: workflow');
    await acceptedOutsideReview(workflow.task.id, 'workflow');
    const historical = await reviewed('Multi: historical');
    await acceptedOutsideReview(historical.task.id, 'historical');
    const open = await reviewed('Multi: still in review');
    await evidence('task', open.task.id, '3');
    const req = await requirement('Multi', [
      cited.task.id,
      noneCited.task.id,
      notStated.task.id,
      workflow.task.id,
      historical.task.id,
      open.task.id,
    ]);

    const tr = await trace(req);
    const expected = {
      acceptedTasks: 5,
      acceptedWithCitedEvidence: 1,
      acceptedNoneCited: 1,
      acceptedNotStated: 1,
      acceptedByWorkflow: 1,
      acceptedHistorical: 1,
    };
    expect(tr.acceptanceCitations).toEqual(expected);
    const citation = (id: string) => tr.tasks.find((x) => x.id === id)!.acceptance?.citation;
    expect(citation(cited.task.id)).toBe('cited');
    expect(citation(noneCited.task.id)).toBe('none_cited');
    expect(citation(notStated.task.id)).toBe('not_stated');
    expect(citation(workflow.task.id)).toBe('workflow');
    expect(tr.tasks.find((x) => x.id === workflow.task.id)!.acceptance!.kind).toBe('workflow');
    expect(citation(historical.task.id)).toBe('historical');
    expect(tr.tasks.find((x) => x.id === historical.task.id)!.acceptance!.kind).toBe('historical');
    expect(tr.tasks.find((x) => x.id === open.task.id)!.acceptance).toBeNull();
    expect((await listed(req)).acceptanceCitations).toEqual(expected);

    // An unlinked requirement counts nothing.
    const empty = await requirement('Nothing linked', []);
    expect((await listed(empty)).acceptanceCitations).toEqual(none);
    expect((await trace(empty)).acceptanceCitations).toEqual(none);
  });

  it('refuses a citation of another task’s evidence on write, and counts nothing', async () => {
    const { task: t, version } = await reviewed('Cites foreign evidence');
    const other = await reviewed('Foreign evidence owner');
    const foreign = await evidence('run', other.run.id, '4');
    const e = await accept(t.id, version, { evidenceIds: [foreign] }).expect(404);
    expect(e.body.errors).toEqual([expect.objectContaining({ path: 'evidenceIds' })]);
    const req = await requirement('Foreign', [t.id]);
    expect((await trace(req)).acceptanceCitations).toEqual(none);
    expect((await detail(t.id)).task.state).toBe('in_review');
  });

  it('another tenant sees neither the list counts nor the trace', async () => {
    const { task: t, version } = await reviewed('Private acceptance');
    const ev = await evidence('task', t.id, '5');
    await accept(t.id, version, { evidenceIds: [ev] }).expect(200);
    const req = await requirement('Private', [t.id]);
    await bob.get(`/v1/requirements/${req}/trace`, bh).expect(404);
    await bob.get(`/v1/projects/${p.analyticsProject}/requirements`, bh).expect(404);
    // Without a membership of this tenant, the requirement does not exist for them.
    await bob.get(`/v1/requirements/${req}/trace`, h).expect(404);
  });
});
