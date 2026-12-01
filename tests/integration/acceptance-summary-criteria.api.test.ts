import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  KnowledgeIngestFailureList,
  SearchPage,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0115: the knowledge summary of an accepted task carries each recorded criterion assessment
 * (ADR-0105) beside its exact accepted criterion, with the cited evidence it names and a link
 * back to the decision, built from the receipt written in the acceptance transaction. Supported,
 * explicitly unassessed and "no assessment recorded" stay distinct; linked evidence that was not
 * cited is listed apart. Real PostgreSQL, Keycloak tokens and Temporal; run outcome, evidence and
 * pull requests are arranged directly, every acceptance goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sha = (c: string) => c.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const CRITERIA = ['Totals match', 'Totals match', 'Export is documented'];

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);

async function reviewed(title: string, criteria: string[] = CRITERIA, description = 'Do it') {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description, acceptanceCriteria: criteria },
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
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return { task: t, run, version: (await detail(t.id)).task.version };
}
async function evidence(subjectType: string, subjectId: string, c: string, uri: string) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, summary, verifier_id)
     VALUES ($1,$2,$3,$4,'ci_check','github',$5,$6,'{"conclusion":"success"}',$7) RETURNING id`,
    [tenant, p.company, subjectType, subjectId, uri, digest(c), ids.alice],
  );
  return r.rows[0]!.id;
}
async function pullRequest(taskId: string, runId: string, number: number) {
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, checks_head_sha, checks_completeness, observed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open','success',$8,'complete',now()) RETURNING id`,
    [
      tenant,
      p.company,
      ids.repo,
      taskId,
      runId,
      number,
      `https://github.com/acme/insights/pull/${number}`,
      sha('a'),
      sha('f'),
    ],
  );
  return r.rows[0]!.id;
}
const accept = (taskId: string, version: number, body: Record<string, unknown>) =>
  dave
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', ...body },
      ifm(version),
    );
const supported = (position: number, evidenceIds: string[], criteria = CRITERIA) => ({
  position,
  criterion: criteria[position],
  assessment: 'supported',
  evidenceIds,
});
const unassessed = (position: number, criteria = CRITERIA) => ({
  position,
  criterion: criteria[position],
  assessment: 'unassessed',
});
/** The summary ingested for a task, or undefined. */
const summaryOf = async (taskId: string) =>
  (
    await db.su.query<{ id: string; body: string }>(
      `SELECT id, body FROM knowledge_items WHERE origin_task_id = $1`,
      [taskId],
    )
  ).rows[0];
/** The lines of the body between a heading line (matched by prefix) and the next blank line. */
const block = (body: string, heading: string) => {
  const lines = body.split('\n');
  const at = lines.findIndex((l) => l.startsWith(heading));
  expect(at, heading).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > at && l === '');
  return lines.slice(at + 1, end === -1 ? undefined : end);
};
/** ADR-0120: the short reference a cited record is listed under (`E1`, …). */
const refOf = (body: string, evidenceId: string) => {
  const line = block(body, 'Cited by the reviewer:').find((l) =>
    l.includes(`[evidence ${evidenceId}]`),
  );
  const m = line?.match(/ \((E\d+)\)$/);
  expect(m, `reference of ${evidenceId}`).toBeTruthy();
  return m![1]!;
};
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
/** Criterion `n` (1-based) and the indented lines under it. */
const criterion = (lines: string[], n: number) => {
  const at = lines.findIndex((l) => l.startsWith(`${n}. `));
  expect(at, `criterion ${n}`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((l, i) => i > at && /^\d+\. /.test(l));
  return lines.slice(at, next === -1 ? undefined : next);
};

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-summary-criteria-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'summary-criteria');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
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
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('criterion-level evidence in the acceptance summary (ADR-0115)', () => {
  it('puts each assessment beside its exact criterion and keeps uncited evidence apart', async () => {
    const { task: t, run, version } = await reviewed('Mixed assessments');
    const pr = await pullRequest(t.id, run.id, 51);
    const onPr = await evidence('pull_request', pr, '1', 'https://ci.test/pr-checks');
    const onRun = await evidence('run', run.id, '2', 'https://ci.test/run-tests');
    const uncited = await evidence('task', t.id, '3', 'https://ci.test/lint');
    await accept(t.id, version, {
      reviewedRunId: run.id,
      evidenceIds: [onPr, onRun],
      criterionAssessments: [supported(0, [onPr]), supported(1, [onRun]), unassessed(2)],
    }).expect(200);
    const acceptance = (await detail(t.id)).acceptance!;
    const s = (await summaryOf(t.id))!;

    // A link back to the decision: the acceptance transition and its receipt on the task page.
    expect(s.body).toContain(
      `Decision: acceptance ${acceptance.transitionId} of version ${acceptance.taskVersion}, receipt at /t/${tenant}/task/${t.id}#receipt-h`,
    );
    const lines = block(s.body, 'Acceptance criteria (');
    expect(s.body).toContain(
      `Acceptance criteria (version ${acceptance.taskVersion}; 2 supported by cited evidence, 1 explicitly unassessed):`,
    );
    // ADR-0120: each cited record is described once, under its short reference; the criteria
    // reuse the reference. Identically worded criteria are told apart by position.
    const prRef = refOf(s.body, onPr);
    const runRef = refOf(s.body, onRun);
    expect(prRef).not.toBe(runRef);
    expect(criterion(lines, 1)).toEqual([
      '1. Totals match',
      `   Supported by cited evidence: ${prRef}`,
    ]);
    expect(criterion(lines, 2)).toEqual([
      '2. Totals match',
      `   Supported by cited evidence: ${runRef}`,
    ]);
    expect(block(s.body, 'Cited by the reviewer:').join('\n')).toContain(
      `(https://ci.test/run-tests) ${digest('2')}`,
    );
    // Uncited evidence is never placed under a criterion, and is listed apart from citations.
    expect(lines.join('\n')).not.toContain(uncited);
    expect(s.body).toContain('Evidence (3; the reviewer cited 2):');
    const cited = block(s.body, 'Cited by the reviewer:');
    expect(cited.filter((l) => l.startsWith('- [cited] '))).toHaveLength(2);
    expect(cited.join('\n')).not.toContain(uncited);
    const rest = s.body.slice(s.body.indexOf('Linked to the task, not cited by the reviewer:'));
    expect(rest).toContain(`[evidence ${uncited}]`);
    expect(rest).not.toContain('[cited]');

    // The summary is found by the tenant search, by a criterion's words.
    const found = SearchPage.parse(
      (
        await alice
          .get(`/v1/tenants/${tenant}/search?q=${encodeURIComponent('Mixed assessments')}`)
          .expect(200)
      ).body,
    );
    expect(found.items.filter((i) => i.kind === 'knowledge').map((i) => i.id)).toContain(s.id);
  });

  it('lists one citation under every criterion it supports', async () => {
    const { task: t, run, version } = await reviewed('One record, several criteria');
    const ev = await evidence('run', run.id, '4', 'https://ci.test/all');
    await accept(t.id, version, {
      evidenceIds: [ev],
      criterionAssessments: [supported(0, [ev]), supported(1, [ev]), unassessed(2)],
    }).expect(200);
    const s = (await summaryOf(t.id))!;
    const lines = block(s.body, 'Acceptance criteria (');
    // ADR-0120: described once, referenced beside each criterion it supports.
    expect(refOf(s.body, ev)).toBe('E1');
    expect(s.body.split(ev)).toHaveLength(2);
    expect(criterion(lines, 1)[1]).toBe('   Supported by cited evidence: E1');
    expect(criterion(lines, 2)[1]).toBe('   Supported by cited evidence: E1');
    expect(criterion(lines, 3).join('\n')).not.toContain('E1');
    expect(s.body).toContain('Evidence (1; the reviewer cited 1):');
  });

  it('says no assessment was recorded when the receipt cites evidence but assesses no criterion', async () => {
    const { task: t, run, version } = await reviewed('Citations without assessments');
    const ev = await evidence('run', run.id, '5', 'https://ci.test/none');
    await accept(t.id, version, { evidenceIds: [ev] }).expect(200);
    expect((await detail(t.id)).acceptance!.criterionAssessments).toBeNull();
    const s = (await summaryOf(t.id))!;
    expect(s.body).toContain(
      'no per-criterion assessment was recorded, so the cited evidence below supports the acceptance as a whole, not a named criterion',
    );
    expect(block(s.body, 'Acceptance criteria (')).toEqual([
      '- Totals match',
      '- Totals match',
      '- Export is documented',
    ]);
    expect(s.body).not.toContain('Supported by cited evidence');
    expect(s.body).not.toContain('Unassessed:');
    expect(s.body).toContain(`- [cited] ci_check from github (https://ci.test/none)`);
  });

  it('still records nothing for an acceptance without evidence', async () => {
    const { task: t, version } = await reviewed('No evidence at all');
    await accept(t.id, version, {
      criterionAssessments: [unassessed(0), unassessed(1), unassessed(2)],
    }).expect(200);
    expect((await detail(t.id)).task.state).toBe('accepted');
    expect(await summaryOf(t.id)).toBeUndefined();
  });

  it('keeps a huge multibyte assessed summary searchable within the body limit', async () => {
    // ADR-0120: 3-byte characters, one citation shared by 15 criteria, 5 explicitly unassessed,
    // and uncited evidence. Unbudgeted, this summary exceeded the 51,200-byte body limit.
    const big = Array.from({ length: 20 }, (_, i) => `${i} ${'€'.repeat(490)}`);
    const {
      task: t,
      run,
      version,
    } = await reviewed('Huge assessed write-up', big, '€'.repeat(10_000));
    const ev = await evidence('run', run.id, '6', 'https://ci.test/huge');
    const loose = await evidence('task', t.id, '7', 'https://ci.test/loose');
    await accept(t.id, version, {
      evidenceIds: [ev],
      criterionAssessments: big.map((_, i) =>
        i % 4 === 3 ? unassessed(i, big) : supported(i, [ev], big),
      ),
    }).expect(200);
    const after = await detail(t.id);
    expect(after.task.state).toBe('accepted');
    expect(after.acceptance!.criterionAssessments).toHaveLength(20);
    const items = await db.su.query<{ id: string; body: string }>(
      `SELECT id, body FROM knowledge_items WHERE origin_task_id = $1`,
      [t.id],
    );
    expect(items.rows).toHaveLength(1);
    const s = items.rows[0]!;
    expect(bytes(s.body)).toBeLessThanOrEqual(51_200);
    expect(s.body).toContain(`receipt at /t/${tenant}/task/${t.id}#receipt-h`);
    expect(s.body).toContain('15 supported by cited evidence, 5 explicitly unassessed):');
    const lines = block(s.body, 'Acceptance criteria (');
    expect(lines.filter((l) => l === '   Supported by cited evidence: E1')).toHaveLength(15);
    expect(lines.filter((l) => l.startsWith('   Unassessed:'))).toHaveLength(5);
    expect(lines.join('\n')).not.toContain(loose);
    // Shortened text is marked and the summary points at the full receipt.
    expect(s.body).toMatch(/€…/);
    expect(s.body).toContain(`was shortened. Full detail: /t/${tenant}/task/${t.id}#receipt-h`);
    // Cited and merely linked evidence stay apart, and both stay linked to the item.
    expect(refOf(s.body, ev)).toBe('E1');
    expect(block(s.body, 'Linked to the task, not cited by the reviewer:').join('\n')).toContain(
      `[evidence ${loose}]`,
    );
    const linked = await db.su.query<{ evidence_id: string }>(
      `SELECT evidence_id FROM knowledge_evidence WHERE knowledge_item_id = $1 ORDER BY evidence_id`,
      [s.id],
    );
    expect(linked.rows.map((r) => r.evidence_id).sort()).toEqual([ev, loose].sort());
    // Found by the tenant search.
    const found = SearchPage.parse(
      (
        await alice
          .get(`/v1/tenants/${tenant}/search?q=${encodeURIComponent('Huge assessed write-up')}`)
          .expect(200)
      ).body,
    );
    expect(found.items.filter((i) => i.kind === 'knowledge').map((i) => i.id)).toContain(s.id);
  });

  it('keeps the acceptance and its assessments when ingestion fails for another reason', async () => {
    // An independent failure inside the savepoint (injected by a trigger on the test database).
    await db.su.query(`CREATE FUNCTION test_reject_summary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected ingestion failure' USING ERRCODE = 'P0001'; END $$`);
    await db.su.query(`CREATE TRIGGER test_reject_summary BEFORE INSERT ON knowledge_items
      FOR EACH ROW WHEN (NEW.title = 'Task accepted: Ingestion breaks')
      EXECUTE FUNCTION test_reject_summary()`);
    try {
      const { task: t, run, version } = await reviewed('Ingestion breaks');
      const ev = await evidence('run', run.id, '8', 'https://ci.test/breaks');
      await accept(t.id, version, {
        evidenceIds: [ev],
        criterionAssessments: [supported(0, [ev]), supported(1, [ev]), unassessed(2)],
      }).expect(200);
      const after = await detail(t.id);
      expect(after.task.state).toBe('accepted');
      expect(after.acceptance!.criterionAssessments).toHaveLength(3);
      expect(await summaryOf(t.id)).toBeUndefined();
      const failures = KnowledgeIngestFailureList.parse(
        (await alice.get(`/v1/companies/${p.company}/knowledge/ingest-failures`, h).expect(200))
          .body,
      ).items;
      expect(failures.find((f) => f.subjectId === t.id)).toMatchObject({
        subjectType: 'task',
        errorCode: 'P0001',
      });
    } finally {
      await db.su.query(`DROP TRIGGER test_reject_summary ON knowledge_items`);
      await db.su.query(`DROP FUNCTION test_reject_summary()`);
    }
  });
});
