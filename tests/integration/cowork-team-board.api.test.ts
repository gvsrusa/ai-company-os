import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  Objective,
  Project,
  RunReviewList,
  Task,
  TeamBoard,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { appliedPlan } from '../support/team-board.js';

/**
 * Cowork 16 (docs/design/cowork/BATCH2.md §16): an applied plan read as an objective Team board.
 * Plans are applied, tasks moved, runs queued, reviews requested and work accepted through the
 * public API with real Keycloak tokens and real PostgreSQL RLS. What only a worker or GitHub
 * produces is arranged directly, as in run-review.api.test.ts: a run's success, its pull request
 * and its head, a review run's findings, an agent's approval request, an evidence record, and the
 * assignee column a run start writes. Runs are queued on a task queue nobody polls.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let objective: string;
let older: { draftId: string; tasks: Record<string, string> };
let latest: { draftId: string; tasks: Record<string, string> };
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const url = (draftId?: string) =>
  `/v1/objectives/${objective}/team-board${draftId ? `?draftId=${draftId}` : ''}`;
const board = async (draftId?: string, who = alice) =>
  TeamBoard.parse((await who.get(url(draftId), h).expect(200)).body);
const row = (b: ReturnType<typeof TeamBoard.parse>, key: string) => {
  const t = b.tasks.find((x) => x.key === key);
  if (!t) throw new Error(`no ${key} on the board`);
  return t;
};
const task = async (id: string) =>
  Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
const move = async (id: string, to: string, reason = 'go') =>
  alice
    .post(`/v1/tasks/${id}/transitions`, { to, reason }, ifm((await task(id)).version))
    .expect(200);

async function employee(slug: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `team-board-idle-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'team-board');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  ids.ada = await employee('ada');
  ids.rex = await employee('rex');
  ids.pat = await employee('pat');
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/shop' },
        h,
      )
      .expect(201)
  ).body.id as string;
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Grow exports' }, h)
        .expect(201)
    ).body,
  ).id;
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: objective }, ifm(commerce.version))
    .expect(200);
  const plan = {
    tenant,
    company: p.company,
    objective,
    project: p.commerceProject,
    planner: ids.ada,
    by: ids.alice,
  };
  older = await appliedPlan(db, alice, h, {
    ...plan,
    tasks: [{ key: 'guide', title: 'Write the guide' }],
  });
  latest = await appliedPlan(db, alice, h, {
    ...plan,
    tasks: [
      { key: 'schema', title: 'Design the schema' },
      { key: 'guide', title: 'Write the guide' },
      { key: 'guide-2', title: 'Write the guide' },
      { key: 'api', title: 'Build the API', dependsOn: ['schema'] },
      { key: 'feed', title: 'Consume the feed', dependsOn: ['schema'] },
      { key: 'held', title: 'Held work' },
    ],
  });
  // The feed waits on the schema, but a published capability request stands in for it (the
  // launch rule's exception for satisfied capability dependencies).
  ids.request = (
    await q<{ id: string }>(
      `INSERT INTO capability_requests (tenant_id, company_id, requester_project_id, consumer_application_id, provider_application_id, provider_project_id, title, requested_outcome, acceptance_criteria, gap_evidence, target_environment, data_classification, priority, requested_by, state, provider_task_id)
       VALUES ($1,$2,$3,$4,$5,$6,'Order feed','outcome','["x"]','gap','staging','internal',3,$7,'published',$8) RETURNING id`,
      [
        tenant,
        p.company,
        p.commerceProject,
        p.commerceApp,
        p.analyticsApp,
        p.analyticsProject,
        ids.alice,
        latest.tasks.schema,
      ],
    )
  )[0]!.id;
  await q(
    `INSERT INTO capability_request_links (tenant_id, company_id, request_id, blocked_task_id) VALUES ($1,$2,$3,$4)`,
    [tenant, p.company, ids.request, latest.tasks.feed],
  );
  // Employees chosen for two tasks (the column a run start writes); pat is then paused.
  await q(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [latest.tasks.guide, ids.ada]);
  await q(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [latest.tasks.held, ids.pat]);
  const pat = Agent.parse((await alice.get(`/v1/agents/${ids.pat}`, h).expect(200)).body);
  await alice.patch(`/v1/agents/${ids.pat}`, { status: 'paused' }, ifm(pat.version)).expect(200);
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork team board', () => {
  it('opens the latest applied plan and names it; an older plan opens by id', async () => {
    const b = await board();
    expect(b.plan).toMatchObject({
      draftId: latest.draftId,
      project: { id: p.commerceProject, name: 'Commerce' },
      appliedBy: ids.alice,
    });
    expect(b.plans.map((x) => x.draftId)).toEqual([latest.draftId, older.draftId]);
    expect(b.plans.map((x) => x.taskCount)).toEqual([6, 1]);
    expect(b.viewer).toEqual({ canStart: true, canReview: true });
    // Every assignment is a task the selected plan created, in plan order.
    expect(b.tasks.map((t) => t.taskId)).toEqual(
      ['schema', 'guide', 'guide-2', 'api', 'feed', 'held'].map((k) => latest.tasks[k]),
    );
    const o = await board(older.draftId);
    expect(o.plan!.draftId).toBe(older.draftId);
    expect(o.tasks.map((t) => t.taskId)).toEqual([older.tasks.guide]);
  });

  it('keeps duplicate titles as distinct assignments', async () => {
    const b = await board();
    const guides = b.tasks.filter((t) => t.title === 'Write the guide');
    expect(guides.map((t) => t.key)).toEqual(['guide', 'guide-2']);
    expect(new Set(guides.map((t) => t.taskId)).size).toBe(2);
    expect(guides.map((t) => t.taskId)).not.toContain(older.tasks.guide);
  });

  it('derives readiness from records: blocker, capability edge, unassigned, held, startable', async () => {
    const b = await board();
    const schema = row(b, 'schema');
    expect(schema.stage).toBe('applied');
    expect(schema.implementer).toBeNull();
    expect(schema.readiness).toMatchObject({ status: 'unassigned', code: 'no_employee' });

    const apiTask = row(b, 'api');
    expect(apiTask.dependencies).toEqual([
      {
        taskId: latest.tasks.schema,
        title: 'Design the schema',
        state: 'proposed',
        key: 'schema',
        status: 'blocking',
        satisfiedBy: null,
        capabilityRequestId: null,
      },
    ]);
    expect(apiTask.dependenciesComplete).toBe(true);
    expect(apiTask.readiness).toMatchObject({
      status: 'waiting',
      code: 'dependency_open',
      blockerTaskId: latest.tasks.schema,
    });

    // Satisfied by the capability request, but nobody is chosen: not startable.
    const feed = row(b, 'feed');
    expect(feed.dependencies[0]).toMatchObject({
      taskId: latest.tasks.schema,
      status: 'satisfied',
      satisfiedBy: 'capability',
      capabilityRequestId: ids.request,
    });
    expect(feed.readiness.status).toBe('unassigned');

    expect(row(b, 'held')).toMatchObject({
      implementer: { id: ids.pat, name: 'pat', source: 'assignee' },
      readiness: { status: 'held', code: 'agent_paused' },
    });
    expect(row(b, 'guide')).toMatchObject({
      implementer: { id: ids.ada, source: 'assignee' },
      readiness: { status: 'startable' },
    });
    // Evidence: none recorded is an empty, complete list.
    expect(row(b, 'guide')).toMatchObject({ evidence: [], evidenceTruncated: false });
  });

  it('separates a completed run, independent findings, a moved head and a human acceptance', async () => {
    const schemaId = latest.tasks.schema!;
    await alice
      .patch(
        `/v1/tasks/${schemaId}`,
        { repositoryId: ids.repo },
        ifm((await task(schemaId)).version),
      )
      .expect(200);
    await move(schemaId, 'ready');
    const run = AgentRun.parse(
      (
        await alice
          .post(
            `/v1/tasks/${schemaId}/runs`,
            { agentId: ids.ada },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(202)
      ).body,
    );
    let s = row(await board(), 'schema');
    expect(s).toMatchObject({
      stage: 'run_active',
      implementer: { id: ids.ada, source: 'run' },
      run: { id: run.id, state: 'queued', outcome: null },
      readiness: { status: 'underway' },
    });
    // The worker's result, arranged: the run finished with a pull request; the task is in review.
    await q(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      [run.id],
    );
    await q(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [schemaId]);
    ids.pr = (
      await q<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,7,'https://github.com/acme/shop/pull/7','work',$6,'main',$7,'open',now()) RETURNING id`,
        [tenant, p.company, ids.repo, schemaId, run.id, sha('1'), sha('0')],
      )
    )[0]!.id;
    s = row(await board(), 'schema');
    expect(s.stage).toBe('completed_unverified');
    expect(s.acceptance).toBeNull();
    expect(s.run).toMatchObject({
      outcome: 'completed_unverified',
      pullRequest: { id: ids.pr, number: 7, headSha: sha('1') },
    });
    // Accepting is not implied: the dependent is still waiting on an unaccepted task.
    expect(row(await board(), 'api').readiness.status).toBe('waiting');

    // An independent review by a different employee, through the API.
    const review = AgentRun.parse(
      (
        await alice
          .post(
            `/v1/agent-runs/${run.id}/reviews`,
            { agentId: ids.rex },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(202)
      ).body,
    );
    s = row(await board(), 'schema');
    expect(s.stage).toBe('review_requested');
    const listed = RunReviewList.parse(
      (await alice.get(`/v1/agent-runs/${run.id}/reviews`, h).expect(200)).body,
    ).items[0]!;
    expect(s.reviews).toEqual([
      {
        reviewRunId: review.id,
        agent: { id: ids.rex, name: 'rex' },
        state: 'queued',
        outcome: null,
        headSha: listed.headSha,
        bundleDigest: listed.bundleDigest,
        requestedAt: listed.requestedAt,
        current: true,
        mandateId: null,
        findings: { high: 0, medium: 0, low: 0 },
      },
    ]);
    // The reviewer's findings, arranged as the worker records them.
    await q(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      [review.id],
    );
    await q(
      `INSERT INTO run_review_findings (tenant_id, company_id, run_id, ordinal, severity, message)
       VALUES ($1,$2,$3,0,'high','Missing index'), ($1,$2,$3,1,'low','Typo')`,
      [tenant, p.company, review.id],
    );
    s = row(await board(), 'schema');
    expect(s.stage).toBe('findings_received');
    expect(s.reviews[0]).toMatchObject({ current: true, findings: { high: 1, medium: 0, low: 1 } });
    expect(s.acceptance).toBeNull();

    // The pull request head moves: the earlier findings no longer describe the change.
    await q(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [ids.pr, sha('2')]);
    s = row(await board(), 'schema');
    expect(s.stage).toBe('review_stale');
    expect(s.reviews[0]!.current).toBe(false);

    // An approval an agent asked for during the run, and evidence recorded about the run.
    ids.approval = (
      await q<{ id: string }>(
        `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at)
         VALUES ($1,$2,'pull_request.merge','{"pr":7}','sha256:' || repeat('9', 64),'agent',$3,$4,'merge it',0,1,'admin',now() + interval '1 hour') RETURNING id`,
        [tenant, p.company, ids.ada, run.id],
      )
    )[0]!.id;
    ids.evidence = (
      await q<{ id: string }>(
        `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, content_sha256, verifier_id)
         VALUES ($1,$2,'run',$3,'ci_check','github','sha256:' || repeat('e', 64),$4) RETURNING id`,
        [tenant, p.company, run.id, ids.alice],
      )
    )[0]!.id;
    s = row(await board(), 'schema');
    expect(s.approvals).toEqual([
      expect.objectContaining({ id: ids.approval, runId: run.id, status: 'pending' }),
    ]);
    expect(s.evidence).toEqual([
      expect.objectContaining({
        evidenceId: ids.evidence,
        subjectType: 'run',
        subjectId: run.id,
        digest: `sha256:${'e'.repeat(64)}`,
      }),
    ]);
    // Other tasks of the plan do not see this run's approval or evidence.
    expect(row(await board(), 'guide')).toMatchObject({ approvals: [], evidence: [] });

    // A later human acceptance is its own record.
    await move(schemaId, 'accepted', 'Matches the criteria');
    s = row(await board(), 'schema');
    const accepted = await q<{ id: string }>(
      `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
      [schemaId],
    );
    expect(s).toMatchObject({
      stage: 'accepted',
      state: 'accepted',
      readiness: { status: 'finished' },
      acceptance: {
        transitionId: accepted[0]!.id,
        acceptedBy: ids.alice,
        actorType: 'human',
      },
    });
    expect(s.acceptance!.receipt).toMatchObject({ evidenceBasis: 'not_stated' });
    // Its dependents now see a satisfied edge; the api task still has nobody chosen.
    const apiTask = row(await board(), 'api');
    expect(apiTask.dependencies[0]).toMatchObject({ status: 'satisfied', satisfiedBy: 'accepted' });
    expect(apiTask.readiness.status).toBe('unassigned');
  });

  it('records an authorization as authorized, never as startable', async () => {
    const guide2 = latest.tasks['guide-2']!;
    const v = (await task(guide2)).version;
    // Launch through the existing handler: it starts now (nothing blocks it).
    await alice
      .post(
        `/v1/plan-drafts/${latest.draftId}/launch`,
        { items: [{ taskId: guide2, agentId: ids.ada, expectedVersion: v }] },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(200);
    const t = row(await board(), 'guide-2');
    expect(t.launch).toMatchObject({ outcome: 'started', agentId: ids.ada });
    expect(t.implementer).toMatchObject({ id: ids.ada, source: 'launch' });
    expect(t.readiness.status).toBe('underway');
  });

  it('shows each shown run’s admission disposition; a legacy run has none; reading writes nothing', async () => {
    const shown = (b: ReturnType<typeof TeamBoard.parse>) =>
      b.tasks.flatMap((t) => (t.run ? [t.run.id] : []));
    const runs = shown(await board());
    expect(runs.length).toBeGreaterThanOrEqual(2);
    const admitted = await q<{ run_id: string }>(
      `SELECT run_id::text AS run_id FROM admission_requests WHERE run_id = ANY($1::uuid[])`,
      [runs],
    );
    expect(admitted.length).toBeGreaterThanOrEqual(2);
    // Make one shown run a legacy run: no admission record (arranged, bypassing guard triggers).
    const legacy = admitted[0]!.run_id;
    await db.su.query('BEGIN');
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(`DELETE FROM admission_requests WHERE run_id = $1`, [legacy]);
    await db.su.query('COMMIT');
    const writes = async () =>
      (
        await q<{ n: string }>(
          `SELECT (SELECT count(*) FROM admission_requests) + (SELECT count(*) FROM outbox_events)
                  + (SELECT count(*) FROM agent_runs) AS n`,
        )
      )[0]!.n;
    const before = await writes();
    const b = await board();
    expect(Object.keys(b.admission ?? {}).sort()).toEqual(
      admitted
        .map((r) => r.run_id)
        .filter((r) => r !== legacy)
        .sort(),
    );
    expect(b.admission?.[legacy]).toBeUndefined();
    // Each badge says what the run's own admission reader says.
    for (const [run, a] of Object.entries(b.admission ?? {})) {
      const one = (await alice.get(`/v1/agent-runs/${run}/admission`, h).expect(200)).body;
      expect(a).toEqual({ disposition: one.request.disposition, reason: one.request.reason });
    }
    // The auditor sees the same projection; a refresh changes nothing and writes nothing.
    expect((await board(undefined, carol)).admission).toEqual(b.admission);
    expect((await board()).admission).toEqual(b.admission);
    expect(await writes()).toBe(before);
  });

  it('lets an auditor read the board without action rights', async () => {
    const b = await board(undefined, carol);
    expect(b.viewer).toEqual({ canStart: false, canReview: false });
    expect(b.tasks.length).toBe(6);
  });

  it('returns an authorized empty board for an objective without an applied plan', async () => {
    const other = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Nothing planned' }, h)
          .expect(201)
      ).body,
    ).id;
    const b = TeamBoard.parse(
      (await alice.get(`/v1/objectives/${other}/team-board`, h).expect(200)).body,
    );
    expect(b).toMatchObject({ objectiveId: other, plan: null, plans: [], tasks: [] });
  });
});
