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
 * Acceptance receipts (ADR-0073). Real PostgreSQL, Keycloak tokens and Temporal; no worker
 * listens, so a started run stays queued. What only a run or GitHub produces (the run ending,
 * evidence, a pull request and its later CI refresh) is arranged directly; every decision under
 * test goes through the public API.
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
          { title, description: 'Do it', acceptanceCriteria: ['Totals match', 'Refunds listed'] },
          h,
        )
        .expect(201)
    ).body,
  );
}
const detail = async (id: string) => {
  const path = `/v1/tasks/${id}`;
  const [migrated, original] = await Promise.all(
    [nativeAlice, alice].map((api) => api.get(path, h).expect(200)),
  );
  expect(migrated.headers.etag).toBe(original.headers.etag);
  expect(migrated.body).toEqual(original.body);
  return TaskDetail.parse(migrated.body);
};
async function reviewed(title: string) {
  const t = await task(title);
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
const accept = (
  taskId: string,
  version: number,
  body: Record<string, unknown>,
  who = dave,
  headers = ifm(version),
) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', ...body },
      headers,
    );
const receipts = async (taskId: string) =>
  (
    await db.su.query<Record<string, unknown>>(
      'SELECT * FROM task_acceptance_receipts WHERE task_id = $1',
      [taskId],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-receipts-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'receipts-tenant');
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
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'receipts-other') };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('acceptance receipts (ADR-0073)', () => {
  it('freezes the version, criteria, reviewer, run, cited evidence and pull request head', async () => {
    const { task: t, run, version } = await reviewed('Refund totals');
    const pr = await pullRequest(t.id, run.id, sha('a'));
    const cited = await evidence('pull_request', pr, 'b');
    const other = await evidence('run', run.id, 'c');
    await accept(t.id, version, { reviewedRunId: run.id, evidenceIds: [cited] }).expect(200);

    const d = await detail(t.id);
    expect(d.task.state).toBe('accepted');
    expect(d.acceptance).toMatchObject({
      kind: 'recorded',
      acceptedBy: ids.dave,
      reason: 'Totals match the ledger',
      taskVersion: version,
      taskTitle: 'Refund totals',
      acceptanceCriteria: ['Totals match', 'Refunds listed'],
      reviewBasis: 'reviewer',
      reviewedRunId: run.id,
      evidenceBasis: 'cited',
      pullRequest: {
        id: pr,
        number: prNumber,
        headSha: sha('a'),
        checksStatus: 'success',
        checksHeadSha: sha('a'),
      },
    });
    expect(d.acceptance!.evidence).toEqual([
      expect.objectContaining({
        evidenceId: cited,
        contentSha256: digest('b'),
        observedAt: expect.any(String),
      }),
    ]);
    expect(d.acceptance!.evidence.map((e) => e.evidenceId)).not.toContain(other);
    const tr = d.transitions.findLast((x) => x.toState === 'accepted')!;
    expect(tr).toMatchObject({ reviewedRunId: run.id, id: d.acceptance!.transitionId });

    // A later CI refresh: a new head, new checks and a new evidence record. The receipt keeps
    // what was accepted.
    await db.su.query(
      `UPDATE pull_requests SET head_sha = $2, checks_status = 'failure', checks_head_sha = $2 WHERE id = $1`,
      [pr, sha('d')],
    );
    const later = await evidence('pull_request', pr, 'e');
    const after = await detail(t.id);
    expect(after.acceptance).toEqual(d.acceptance);
    expect(after.acceptance!.evidence.map((e) => e.evidenceId)).not.toContain(later);

    // The receipt and its citations are immutable, even for the database owner.
    await expect(
      db.su.query(`UPDATE task_acceptance_receipts SET pr_head_sha = $2 WHERE task_id = $1`, [
        t.id,
        sha('d'),
      ]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM task_transition_evidence WHERE task_id = $1`, [t.id]),
    ).rejects.toThrow();

    // The knowledge summary says which evidence the reviewer cited.
    const k = await db.su.query<{ body: string }>(
      `SELECT body FROM knowledge_items WHERE origin_task_id = $1`,
      [t.id],
    );
    expect(k.rows[0]!.body).toMatch(/the reviewer cited 1\)/);
    expect(k.rows[0]!.body).toMatch(/- \[cited\] ci_check from github .*sha256:b{64}/);
  });

  it('records an explicit "no evidence cited", and tells it apart from no statement', async () => {
    const a = await reviewed('No evidence, said so');
    await accept(a.task.id, a.version, { noEvidenceCited: true }).expect(200);
    expect((await detail(a.task.id)).acceptance).toMatchObject({
      kind: 'recorded',
      evidenceBasis: 'none_cited',
      evidence: [],
      reviewedRunId: null,
      pullRequest: null,
    });

    const b = await reviewed('No statement');
    await accept(b.task.id, b.version, {}).expect(200);
    expect((await detail(b.task.id)).acceptance).toMatchObject({
      kind: 'recorded',
      evidenceBasis: 'not_stated',
    });

    const c = await reviewed('Both');
    const ev = await evidence('task', c.task.id);
    const r = await accept(c.task.id, c.version, {
      evidenceIds: [ev],
      noEvidenceCited: true,
    }).expect(400);
    expect(r.body.errors).toEqual([expect.objectContaining({ path: 'noEvidenceCited' })]);
    const rw = await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${c.task.id}/transitions`,
        { to: 'ready', reason: 'fix it', noEvidenceCited: true },
        ifm(c.version),
      )
      .expect(400);
    expect(rw.body.code).toBe('validation_failed');
    expect(await receipts(c.task.id)).toEqual([]);
  });

  it('refuses citations of another task and a run of another task, writing nothing', async () => {
    const { task: t, version } = await reviewed('Cites foreign work');
    const other = await reviewed('Foreign work');
    const foreign = await evidence('run', other.run.id);
    const e = await accept(t.id, version, { evidenceIds: [foreign] }).expect(404);
    expect(e.body.errors).toEqual([expect.objectContaining({ path: 'evidenceIds' })]);
    const r = await accept(t.id, version, { reviewedRunId: other.run.id }).expect(404);
    expect(r.body.errors).toEqual([expect.objectContaining({ path: 'reviewedRunId' })]);
    expect((await detail(t.id)).task.state).toBe('in_review');
    expect(await receipts(t.id)).toEqual([]);
  });

  it('a stale review, another tenant, an auditor and the creator write no receipt', async () => {
    const { task: t, run, version } = await reviewed('Guarded acceptance');
    const ev = await evidence('task', t.id);
    // The task changed after the reviewer opened it: the decision is refused (412).
    await accept(t.id, version - 1, { reviewedRunId: run.id, evidenceIds: [ev] }).expect(412);
    await accept(t.id, version, { noEvidenceCited: true }, bob, {
      ...bh,
      'If-Match': `"${version}"`,
    }).expect(404);
    await accept(t.id, version, { noEvidenceCited: true }, carol).expect(403);
    // Alice created the task and dave may review it, so alice may not accept her own work.
    await accept(t.id, version, { noEvidenceCited: true }, alice).expect(403);
    expect((await detail(t.id)).task.state).toBe('in_review');
    expect(await receipts(t.id)).toEqual([]);
    expect((await detail(t.id)).acceptance).toBeNull();
  });

  it('labels an acceptance made before receipts existed as historical', async () => {
    const { task: t } = await reviewed('Accepted long ago');
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [t.id]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'looked fine',$5)`,
      [tenant, p.company, t.id, ids.dave, randomUUID()],
    );
    expect((await detail(t.id)).acceptance).toMatchObject({
      kind: 'historical',
      acceptedBy: ids.dave,
      reason: 'looked fine',
      taskVersion: null,
      acceptanceCriteria: null,
      evidenceBasis: null,
      evidence: [],
      pullRequest: null,
    });
    // A receipt cannot be added afterwards: only in the transaction that accepted the task.
    await expect(
      db.su.query(
        `INSERT INTO task_acceptance_receipts (tenant_id, company_id, task_id, transition_id, source, task_version, task_title, acceptance_criteria, reviewer_id, review_basis, reason, evidence_basis)
         SELECT tenant_id, company_id, task_id, id, 'review', 1, 'x', '[]', actor_id, 'reviewer', 'y', 'none_cited'
           FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
        [t.id],
      ),
    ).rejects.toThrow(/receipt records an acceptance/);
  });

  it('the requirement trace shows each accepted task’s receipt', async () => {
    const { task: t, run, version } = await reviewed('Traced acceptance');
    const pr = await pullRequest(t.id, run.id, sha('7'));
    const ev = await evidence('pull_request', pr);
    await accept(t.id, version, { reviewedRunId: run.id, evidenceIds: [ev] }).expect(200);
    const open = await task('Still open');
    const req = (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/requirements`, { statement: 'Refunds total' }, h)
        .expect(201)
    ).body.id as string;
    for (const subjectId of [t.id, open.id])
      await alice
        .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId }, h)
        .expect(201);
    const tr = RequirementTrace.parse(
      (await carol.get(`/v1/requirements/${req}/trace`, h).expect(200)).body,
    );
    expect(tr.tasks.find((x) => x.id === t.id)!.acceptance).toMatchObject({
      kind: 'recorded',
      acceptedBy: ids.dave,
      taskVersion: version,
      evidenceBasis: 'cited',
      citedEvidenceIds: [ev],
      pullRequestHeadSha: sha('7'),
    });
    expect(tr.tasks.find((x) => x.id === open.id)!.acceptance).toBeNull();
    // Another tenant cannot read the trace.
    await bob.get(`/v1/requirements/${req}/trace`, bh).expect(404);
  });
});
