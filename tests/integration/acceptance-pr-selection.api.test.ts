import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  RequirementTrace,
  Task,
  TaskDetail,
  TaskEvidence,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Acceptance bound to the pull request observation the reviewer saw (ADR-0080). Real PostgreSQL,
 * Keycloak tokens and Temporal; no worker listens. What only a run or GitHub produces (the run
 * ending, a pull request and its CI refresh) is arranged directly; every decision goes through
 * the public API, and the pull request as the reviewer saw it is read through the API too.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let bob: ApiClient; // owner of another tenant
interface Side {
  who: ApiClient;
  tenant: string;
  h: Record<string, string>;
  p: Portfolio;
  repo: string;
  agent: Agent;
}
let a: Side;
let b: Side;
const sha = (c: string) => c.repeat(40);
let prNumber = 0;

async function side(who: ApiClient, name: string): Promise<Side> {
  const tenant = await createTenant(who, name);
  const h = { 'X-Tenant-Id': tenant };
  const p = await seedPortfolio(who, tenant);
  const agent = Agent.parse(
    (
      await who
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
  const repo = (
    await who
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: `https://github.com/acme/${name}` },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { who, tenant, h, p, repo, agent };
}
const ifm = (s: Side, v: number) => ({ ...s.h, 'If-Match': `"${v}"` });
const detail = async (id: string, s = a) =>
  TaskDetail.parse((await s.who.get(`/v1/tasks/${id}`, s.h).expect(200)).body);

/** A task in review with one succeeded run. */
async function reviewed(title: string, s = a) {
  const t = Task.parse(
    (
      await s.who
        .post(
          `/v1/projects/${s.p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Totals match'] },
          s.h,
        )
        .expect(201)
    ).body,
  );
  await s.who
    .at(native.publicUrl)
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(s, t.version))
    .expect(200);
  const startRun = async () => {
    const run = AgentRun.parse(
      (
        await s.who
          .post(
            `/v1/tasks/${t.id}/runs`,
            { agentId: s.agent.id },
            { ...s.h, 'Idempotency-Key': randomUUID() },
          )
          .expect(202)
      ).body,
    );
    await db.su.query(
      `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
      [run.id],
    );
    return run;
  };
  const run = await startRun();
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return { task: t, run, version: (await detail(t.id, s)).task.version };
}
async function pullRequest(s: Side, taskId: string, runId: string, head: string) {
  prNumber += 1;
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, checks, checks_head_sha, checks_completeness, checks_total, observed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open','success',$10,$8,'complete',1,now()) RETURNING id`,
    [
      s.tenant,
      s.p.company,
      s.repo,
      taskId,
      runId,
      prNumber,
      `https://github.com/acme/insights/pull/${prNumber}`,
      head,
      sha('f'),
      JSON.stringify([
        { id: '11', name: 'test', status: 'completed', conclusion: 'success', url: null },
      ]),
    ],
  );
  return r.rows[0]!.id;
}
/** The pull request as the task page shows it to the reviewer (id, head, observation digest). */
async function seen(taskId: string, prId: string, s = a) {
  const reader = client(native.publicUrl, s === a ? 'alice@alpha.test' : 'bob@beta.test');
  const path = `/v1/tasks/${taskId}/evidence`;
  const [current, original] = await Promise.all(
    [reader, s.who].map((who) => who.get(path, s.h).expect(200)),
  );
  expect(current.body).toEqual(original.body);
  expect(current.headers.etag).toBe(original.headers.etag);
  const ev = TaskEvidence.parse(current.body);
  const pr = ev.pullRequests.find((x) => x.id === prId)!;
  return {
    pullRequestId: pr.id,
    headSha: pr.headSha,
    checksObservationSha256: pr.checksObservationSha256,
  };
}
const accept = (taskId: string, version: number, body: Record<string, unknown>, who = dave) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', noEvidenceCited: true, ...body },
      ifm(a, version),
    );
const receipts = async (taskId: string) =>
  (
    await db.su.query<Record<string, unknown>>(
      'SELECT * FROM task_acceptance_receipts WHERE task_id = $1',
      [taskId],
    )
  ).rows;
/** Nothing of an acceptance was written: no move, transition, receipt or knowledge entry. */
async function nothingAccepted(taskId: string) {
  const d = await detail(taskId);
  expect(d.task.state).toBe('in_review');
  expect(d.transitions.some((x) => x.toState === 'accepted')).toBe(false);
  expect(d.acceptance).toBeNull();
  expect(await receipts(taskId)).toEqual([]);
  const k = await db.su.query(`SELECT 1 FROM knowledge_items WHERE origin_task_id = $1`, [taskId]);
  expect(k.rowCount).toBe(0);
}

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-pr-selection-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  a = await side(alice, 'selection-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${a.tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  b = await side(bob, 'selection-other');
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('acceptance names the pull request observation it reviewed (ADR-0080)', () => {
  it('a head moved after the review was rendered is refused, showing what changed', async () => {
    const { task: t, run, version } = await reviewed('Head moves');
    const pr = await pullRequest(a, t.id, run.id, sha('a'));
    const shown = await seen(t.id, pr);
    // A refresh records head B; the task itself is not edited, so If-Match still matches.
    await db.su.query(
      `UPDATE pull_requests SET head_sha = $2, checks_head_sha = $2, observed_at = now() WHERE id = $1`,
      [pr, sha('b')],
    );
    expect((await detail(t.id)).task.version).toBe(version);
    const r = await accept(t.id, version, {
      reviewedRunId: run.id,
      reviewedPullRequest: shown,
    }).expect(409);
    expect(r.body.code).toBe('review_observation_stale');
    expect(r.body.detail).toMatch(/moved from aaaaaaaaaaaa to bbbbbbbbbbbb/);
    expect(r.body.errors).toEqual([
      {
        path: 'reviewedPullRequest.headSha',
        message: expect.stringMatching(/moved from a{12} to b{12} \(checks now success\)/),
      },
    ]);
    // The pull request the page shows now is the new observation.
    expect((await seen(t.id, pr)).headSha).toBe(sha('b'));
    await nothingAccepted(t.id);
  });

  it('a failed rerun at the same head is refused as a changed CI result', async () => {
    const { task: t, run, version } = await reviewed('Rerun fails');
    const pr = await pullRequest(a, t.id, run.id, sha('c'));
    const shown = await seen(t.id, pr);
    await db.su.query(
      `UPDATE pull_requests SET checks_status = 'failure', checks = $2, observed_at = now() WHERE id = $1`,
      [
        pr,
        JSON.stringify([
          { id: '12', name: 'test', status: 'completed', conclusion: 'failure', url: null },
        ]),
      ],
    );
    const r = await accept(t.id, version, { reviewedPullRequest: shown }).expect(409);
    expect(r.body.code).toBe('review_observation_stale');
    expect(r.body.detail).toMatch(/different CI read at c{12} \(now failure\)/);
    expect(r.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedPullRequest.checksObservationSha256' }),
    ]);
    const now = await seen(t.id, pr);
    expect(now.headSha).toBe(sha('c'));
    expect(now.checksObservationSha256).not.toBe(shown.checksObservationSha256);
    await nothingAccepted(t.id);
  });

  it('a refresh in flight when the reviewer submits is waited for, then refused', async () => {
    const { task: t, run, version } = await reviewed('Refresh in flight');
    const pr = await pullRequest(a, t.id, run.id, sha('9'));
    const shown = await seen(t.id, pr);
    // A CI refresh holds the pull request row (not yet committed) as the acceptance arrives.
    await db.su.query('BEGIN');
    await db.su.query(`UPDATE pull_requests SET checks_status = 'failure' WHERE id = $1`, [pr]);
    const pending = accept(t.id, version, { reviewedPullRequest: shown }).then((r) => r);
    await new Promise((r) => setTimeout(r, 300));
    await db.su.query('COMMIT');
    const r = await pending;
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('review_observation_stale');
    await nothingAccepted(t.id);
  });

  it('a second pull request opened after the review cannot replace the selected one', async () => {
    const { task: t, run, version } = await reviewed('Second pull request');
    const first = await pullRequest(a, t.id, run.id, sha('d'));
    const shown = await seen(t.id, first);
    const second = await pullRequest(a, t.id, run.id, sha('e'));
    // A refresh that observes the same result again only changes the read time: same observation.
    await db.su.query(
      `UPDATE pull_requests SET observed_at = now() + interval '1 minute' WHERE id = $1`,
      [first],
    );
    await accept(t.id, version, { reviewedRunId: run.id, reviewedPullRequest: shown }).expect(200);
    const d = await detail(t.id);
    expect(d.acceptance).toMatchObject({
      kind: 'recorded',
      pullRequestSelection: 'reviewed',
      pullRequest: {
        id: first,
        headSha: sha('d'),
        checksStatus: 'success',
        checksObservationSha256: shown.checksObservationSha256,
      },
    });
    expect(d.acceptance!.pullRequest!.id).not.toBe(second);
    expect(await receipts(t.id)).toHaveLength(1);

    // An older client that names nothing keeps the earlier rule (the latest pull request) and the
    // receipt says no selection was stated.
    const legacy = await reviewed('Legacy client');
    await pullRequest(a, legacy.task.id, legacy.run.id, sha('1'));
    const latest = await pullRequest(a, legacy.task.id, legacy.run.id, sha('2'));
    await accept(legacy.task.id, legacy.version, {}).expect(200);
    expect((await detail(legacy.task.id)).acceptance).toMatchObject({
      pullRequestSelection: 'not_stated',
      pullRequest: { id: latest, headSha: sha('2') },
    });

    // The requirement trace tells the three apart.
    const req = (
      await alice
        .post(
          `/v1/projects/${a.p.analyticsProject}/requirements`,
          { statement: 'Reviewed heads' },
          a.h,
        )
        .expect(201)
    ).body.id as string;
    for (const subjectId of [t.id, legacy.task.id])
      await alice
        .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId }, a.h)
        .expect(201);
    const tr = RequirementTrace.parse(
      (await alice.get(`/v1/requirements/${req}/trace`, a.h).expect(200)).body,
    );
    expect(tr.tasks.find((x) => x.id === t.id)!.acceptance).toMatchObject({
      pullRequestSelection: 'reviewed',
      pullRequestHeadSha: sha('d'),
    });
    expect(tr.tasks.find((x) => x.id === legacy.task.id)!.acceptance).toMatchObject({
      pullRequestSelection: 'not_stated',
      pullRequestHeadSha: sha('2'),
    });
  });

  it('accepting without reviewing a pull request is explicit and recorded as such', async () => {
    const { task: t, run, version } = await reviewed('No pull request reviewed');
    const pr = await pullRequest(a, t.id, run.id, sha('3'));
    const shown = await seen(t.id, pr);
    // Both at once, or on a rework, are refused.
    const both = await accept(t.id, version, {
      reviewedPullRequest: shown,
      noPullRequestReviewed: true,
    }).expect(400);
    expect(both.body.code).toBe('validation_failed');
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'fix it', noPullRequestReviewed: true },
        ifm(a, version),
      )
      .expect(400);
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'fix it', reviewedPullRequest: shown },
        ifm(a, version),
      )
      .expect(400);
    // A malformed selection never reaches the service.
    await accept(t.id, version, {
      reviewedPullRequest: { ...shown, checksObservationSha256: 'sha256:xyz' },
    }).expect(400);
    await nothingAccepted(t.id);

    await accept(t.id, version, { noPullRequestReviewed: true }).expect(200);
    expect((await detail(t.id)).acceptance).toMatchObject({
      kind: 'recorded',
      pullRequestSelection: 'none_reviewed',
      pullRequest: null,
    });
    const [row] = await receipts(t.id);
    expect(row).toMatchObject({ pr_selection: 'none_reviewed', pull_request_id: null });
  });

  it('a pull request of another task, another run or another tenant is refused', async () => {
    const { task: t, run, version } = await reviewed('Foreign pull requests');
    const other = await reviewed('Other task');
    const foreign = await pullRequest(a, other.task.id, other.run.id, sha('4'));
    const r = await accept(t.id, version, {
      reviewedPullRequest: await seen(other.task.id, foreign),
    }).expect(404);
    expect(r.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedPullRequest.pullRequestId' }),
    ]);

    // A second run's pull request is not the reviewed run's (the run is a copy of the first:
    // only its identity matters here).
    const cols = (
      await db.su.query<{ c: string }>(
        `SELECT string_agg(quote_ident(column_name), ',') AS c FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'agent_runs'
            AND column_name NOT IN ('id', 'workflow_id', 'created_at')`,
      )
    ).rows[0]!.c;
    const second = (
      await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (workflow_id, ${cols})
         SELECT gen_random_uuid()::text, ${cols} FROM agent_runs WHERE id = $1 RETURNING id`,
        [run.id],
      )
    ).rows[0]!;
    const own = await pullRequest(a, t.id, second.id, sha('5'));
    const m = await accept(t.id, version, {
      reviewedRunId: run.id,
      reviewedPullRequest: await seen(t.id, own),
    }).expect(400);
    expect(m.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedPullRequest.pullRequestId' }),
    ]);

    // Another tenant's pull request does not exist here.
    const theirs = await reviewed('Their task', b);
    const theirPr = await pullRequest(b, theirs.task.id, theirs.run.id, sha('6'));
    const x = await accept(t.id, version, {
      reviewedPullRequest: await seen(theirs.task.id, theirPr, b),
    }).expect(404);
    expect(x.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedPullRequest.pullRequestId' }),
    ]);
    // And the other tenant cannot accept this task with this task's own pull request.
    await bob
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t.id}/transitions`,
        {
          to: 'accepted',
          reason: 'x',
          noEvidenceCited: true,
          reviewedPullRequest: await seen(t.id, own),
        },
        { ...b.h, 'If-Match': `"${version}"` },
      )
      .expect(404);
    await nothingAccepted(t.id);
  });

  it('the database refuses a receipt that does not say how its pull request was chosen', async () => {
    const { task: t, run } = await reviewed('Shape of receipts');
    const pr = await pullRequest(a, t.id, run.id, sha('8'));
    const daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
    // Each attempt runs in its own transaction, with the acceptance the trigger requires.
    const attempt = async (cols: string, vals: string, params: unknown[] = []) => {
      await db.su.query('BEGIN');
      try {
        const tr = await db.su.query<{ id: string }>(
          `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
           VALUES ($1,$2,$3,'in_review','accepted','human',$4,'ok',$5) RETURNING id`,
          [a.tenant, a.p.company, t.id, daveId, randomUUID()],
        );
        await db.su.query(
          `INSERT INTO task_acceptance_receipts (tenant_id, company_id, task_id, transition_id, source, task_version, task_title, acceptance_criteria, reviewer_id, review_basis, reason, evidence_basis, task_description${cols})
           VALUES ($1,$2,$3,$4,'review',1,'x','[]',$5,'reviewer','y','none_cited',(SELECT description FROM tasks WHERE id = $3)${vals})`,
          [a.tenant, a.p.company, t.id, tr.rows[0]!.id, daveId, ...params],
        );
      } finally {
        await db.su.query('ROLLBACK');
      }
    };
    await expect(attempt('', '')).rejects.toThrow(/states how its pull request was chosen/);
    // "reviewed" needs the pull request and its observation; "none_reviewed" has no pull request.
    await expect(attempt(', pr_selection', `, 'reviewed'`)).rejects.toThrow(/pr_selection_shape/);
    await expect(
      attempt(
        ', pr_selection, pull_request_id, pr_number, pr_url, pr_head_sha',
        `, 'none_reviewed', $6, 1, 'https://x', $7`,
        [pr, sha('8')],
      ),
    ).rejects.toThrow(/pr_selection_shape/);
    // The well-formed statement passes the same checks.
    await expect(attempt(', pr_selection', `, 'none_reviewed'`)).resolves.toBeUndefined();
  });
});
