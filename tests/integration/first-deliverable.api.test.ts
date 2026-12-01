import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  InvitationCreated,
  MemberList,
  Task,
  TaskDetail,
  TaskEvidence,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0094: the project checklist carries a founder from the first coding run through its
 * result, its review and the first accepted deliverable (project activation). The end-to-end
 * walk uses real PostgreSQL, Keycloak tokens, Temporal, the platform worker and the Docker
 * sandbox on a real git fixture (a GitHub stand-in, as in ADR-0074's tests): a run that changes
 * nothing, a rework, a replacement run that opens a pull request, and a member's acceptance.
 * Cases only history produces (an acceptance from before receipts were kept) are arranged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner, creates the work
let carol: ApiClient; // auditor
let dave: ApiClient; // member, reviews alice's work
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection: string;
let coder: string;
const names: Record<string, string> = {};
const ids: Record<string, string> = {};
const taskQueue = `first-deliverable-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'Done.' });
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script(messages.filter((m) => m.role === 'assistant').length),
  );
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
type Setup = ReturnType<typeof CodingSetup.parse>;
const setup = async (project: string, who = alice, hh = h) => {
  const path = `/v1/projects/${project}/coding-setup`;
  const [nativeView, original] = await Promise.all(
    [who.at(native.publicUrl), who].map(
      async (client) => (await client.get(path, hh).expect(200)).body,
    ),
  );
  expect(nativeView).toEqual({ ...original, generatedAt: nativeView.generatedAt });
  return CodingSetup.parse(nativeView);
};
const stepOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);

async function project(slug: string) {
  return (
    await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
}
/** A task moved through the states only a run or review reaches (the database checks each). */
async function runTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
/** A coding run as the worker records it, for read-model cases that need no worker. */
async function codingRun(taskId: string, projectId: string, state = 'succeeded') {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}',ARRAY['workspace_write'],$8,'{}',$9,now(),'completed_unverified') RETURNING id`,
      [
        tenant,
        p.company,
        projectId,
        taskId,
        coder,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
        state,
      ],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'first-deliverable');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'first-deliverable-other') };
  p = await seedPortfolio(alice, tenant);
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  for (const m of MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items)
    names[m.userId] = m.displayName;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 8,
        maxToolCalls: 8,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}FIRST_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [connection],
  );
  coder = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'cody',
          name: 'Cody',
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe.skipIf(!dockerUp)('first project deliverable, end to end (ADR-0094)', () => {
  it('a no-change run reaches review; rework, a replacement run and acceptance activate', async () => {
    const proj = p.commerceProject;
    const repo = (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/repositories`,
          { url: 'https://github.com/acme/first-shop' },
          h,
        )
        .expect(201)
    ).body.id as string;
    await db.su.query(
      `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
      [repo, connection],
    );
    standIns.set('acme/first-shop', repoStandIn('acme', 'first-shop', { 'README.md': '# shop\n' }));
    const work = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${proj}/tasks`,
            {
              title: 'Add a checkout note',
              description: 'Write NOTE.md.',
              acceptanceCriteria: ['NOTE.md says hello'],
              repositoryId: repo,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    await alice
      .at(native.publicUrl)
      .post(`/v1/tasks/${work.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
      .expect(200);
    let s = await setup(proj);
    expect(s.ready).toBe(true);
    expect(s.steps.slice(-3).map((x) => [x.key, x.state])).toEqual([
      ['inspect_result', 'waiting'],
      ['review_decision', 'waiting'],
      ['first_deliverable_accepted', 'waiting'],
    ]);
    expect(s.activation).toBeNull();

    // Run 1 changes nothing: no pull request, and it still reaches review.
    script = () => ({ content: 'Nothing needed changing.' });
    const run1 = (await alice.post(`/v1/tasks/${work.id}/runs`, { agentId: coder }, h).expect(202))
      .body as { id: string };
    await waitForRun(
      alice,
      tenant,
      run1.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      120_000,
    );
    expect((await detail(work.id)).task.state).toBe('in_review');
    s = await setup(proj);
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'done',
      subject: { type: 'task', id: work.id },
    });
    expect(stepOf(s, 'run_preview')).toMatchObject({
      state: 'done',
      subject: { type: 'run', id: run1.id },
    });
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'done',
      subject: { type: 'run', id: run1.id },
    });
    expect(stepOf(s, 'inspect_result').evidence).toContain('No files were changed');
    expect(stepOf(s, 'inspect_result').links).toContainEqual({
      label: expect.stringMatching(/^Evidence \(\d+\)$/),
      subject: { type: 'task_evidence', id: work.id },
    });
    // Alice created it and Dave may review: Dave is named, Alice is told who can.
    const review = stepOf(s, 'review_decision');
    expect(review.state).toBe('todo');
    expect(review.evidence).toContain(names[ids.dave]!);
    expect(review.nextAction).toMatchObject({ kind: 'review_task', permitted: false });
    expect(review.nextAction!.label).toBe(`${names[ids.dave]} can: review the work`);
    expect(stepOf(await setup(proj, dave), 'review_decision').nextAction).toMatchObject({
      kind: 'review_task',
      permitted: true,
      label: 'Review the work',
      target: { type: 'task', id: work.id },
    });
    // A succeeded run in review does not activate the project.
    expect(s.activation).toBeNull();
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('todo');
    // The auditor follows the same progress and may take none of the actions.
    const forCarol = await setup(proj, carol);
    expect(forCarol.steps.map((x) => x.state)).toEqual(s.steps.map((x) => x.state));
    expect(forCarol.steps.every((x) => !x.nextAction?.permitted)).toBe(true);

    // Dave requests changes on run 1.
    let v = (await detail(work.id)).task.version;
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${work.id}/transitions`,
        { to: 'ready', reason: 'Write NOTE.md as asked', reviewedRunId: run1.id },
        ifm(v),
      )
      .expect(200);
    s = await setup(proj);
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'todo',
      nextAction: {
        kind: 'start_run',
        label: 'Start the replacement run',
        target: { type: 'task', id: work.id },
      },
      links: [{ label: 'Run sent back', subject: { type: 'run', id: run1.id } }],
    });
    expect(stepOf(s, 'inspect_result').evidence).toContain('Write NOTE.md as asked');
    expect(stepOf(s, 'review_decision').state).toBe('waiting');
    expect(s.activation).toBeNull();

    // Run 2 (the replacement) writes the file and opens a pull request.
    script = (step) =>
      step === 0
        ? { toolCalls: [call('workspace_write', { path: 'NOTE.md', content: 'hello\n' })] }
        : { content: 'Done.' };
    const run2 = (await alice.post(`/v1/tasks/${work.id}/runs`, { agentId: coder }, h).expect(202))
      .body as { id: string };
    await waitForRun(
      alice,
      tenant,
      run2.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      180_000,
    );
    expect((await detail(work.id)).task.state).toBe('in_review');
    const ev = TaskEvidence.parse(
      (await alice.get(`/v1/tasks/${work.id}/evidence`, h).expect(200)).body,
    );
    const pr = ev.pullRequests.find((x) => x.runId === run2.id)!;
    expect(pr).toBeDefined();
    s = await setup(proj);
    const inspect = stepOf(s, 'inspect_result');
    expect(inspect).toMatchObject({ state: 'done', subject: { type: 'run', id: run2.id } });
    expect(inspect.evidence).toContain('replacement run after rework');
    expect(inspect.evidence).toContain(`pull request #${pr.number}`);
    expect(inspect.links).toContainEqual({
      label: `Pull request #${pr.number}`,
      subject: { type: 'pull_request', id: pr.id, taskId: work.id },
    });
    expect(stepOf(s, 'review_decision').state).toBe('todo');
    // An opened pull request and a succeeded run still do not activate the project.
    expect(s.activation).toBeNull();
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('todo');

    // Alice (the creator) cannot accept; Dave accepts run 2 and its pull request.
    v = (await detail(work.id)).task.version;
    await alice
      .at(native.publicUrl)
      .post(`/v1/tasks/${work.id}/transitions`, { to: 'accepted', reason: 'ok' }, ifm(v))
      .expect(403);
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${work.id}/transitions`,
        {
          to: 'accepted',
          reason: 'NOTE.md says hello',
          reviewedRunId: run2.id,
          noEvidenceCited: true,
          reviewedPullRequest: {
            pullRequestId: pr.id,
            headSha: pr.headSha,
            checksObservationSha256: pr.checksObservationSha256,
          },
        },
        ifm(v),
      )
      .expect(200);
    s = await setup(proj);
    expect(s.activation).toMatchObject({
      taskId: work.id,
      acceptedBy: ids.dave,
      attribution: 'receipt',
      runId: run2.id,
      pullRequest: { id: pr.id, number: pr.number, headSha: pr.headSha },
    });
    expect(s.steps.slice(-3).map((x) => x.state)).toEqual(['done', 'done', 'done']);
    const accepted = stepOf(s, 'first_deliverable_accepted');
    expect(accepted.links).toEqual([
      { label: 'Accepted run', subject: { type: 'run', id: run2.id } },
      {
        label: `Pull request #${pr.number}`,
        subject: { type: 'pull_request', id: pr.id, taskId: work.id },
      },
      { label: 'Evidence', subject: { type: 'task_evidence', id: work.id } },
    ]);
    expect(accepted.evidence).toContain(`pull request #${pr.number}`);
    // Another tenant cannot read the progress.
    await bob.at(native.publicUrl).get(`/v1/projects/${proj}/coding-setup`, bh).expect(404);
    await bob.at(native.publicUrl).get(`/v1/projects/${proj}/coding-setup`, h).expect(404);
  }, 400_000);
});

describe('first deliverable from history (ADR-0094)', () => {
  it('an acceptance without a receipt activates with its evidence unspecified', async () => {
    const proj = await project('ledger-history');
    const t = Task.parse(
      (await alice.post(`/v1/projects/${proj}/tasks`, { title: 'Old ledger fix' }, h).expect(201))
        .body,
    );
    await runTo(t.id, 'ready', 'running', 'in_review', 'accepted');
    const x = (
      await db.su.query<{ id: string }>(
        `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
         VALUES ($1,$2,$3,'in_review','accepted','human',$4,'done long ago',$5,'2026-01-05T10:00:00Z') RETURNING id`,
        [tenant, p.company, t.id, ids.dave, randomUUID()],
      )
    ).rows[0]!.id;
    const s = await setup(proj);
    expect(s.activation).toEqual({
      taskId: t.id,
      taskTitle: 'Old ledger fix',
      transitionId: x,
      acceptedAt: '2026-01-05T10:00:00.000Z',
      acceptedBy: ids.dave,
      attribution: 'unspecified',
      runId: null,
      pullRequest: null,
    });
    const step = stepOf(s, 'first_deliverable_accepted');
    expect(step.state).toBe('done');
    expect(step.evidence).toContain('is not recorded');
    expect(step.links.map((l) => l.subject.type)).toEqual(['task_evidence']);
    // The auditor sees the same milestone.
    expect((await setup(proj, carol)).activation?.transitionId).toBe(x);
  });

  it('an acceptance in a sibling project, or by an agent transition, does not activate', async () => {
    const mine = await project('sibling-mine');
    const sibling = await project('sibling-other');
    const a = Task.parse(
      (await alice.post(`/v1/projects/${sibling}/tasks`, { title: 'Sibling work' }, h).expect(201))
        .body,
    );
    await runTo(a.id, 'ready', 'running', 'in_review', 'accepted');
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'fine',$5)`,
      [tenant, p.company, a.id, ids.dave, randomUUID()],
    );
    expect((await setup(sibling)).activation?.taskId).toBe(a.id);
    // This project: a succeeded coding run whose task waits in review, and a green PR on it.
    const b = Task.parse(
      (await alice.post(`/v1/projects/${mine}/tasks`, { title: 'Mine' }, h).expect(201)).body,
    );
    await runTo(b.id, 'ready', 'running', 'in_review');
    const r = await codingRun(b.id, mine);
    const s = await setup(mine);
    expect(s.activation).toBeNull();
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'done',
      subject: { type: 'run', id: r },
    });
    expect(stepOf(s, 'review_decision').state).toBe('todo');
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('todo');
    expect(stepOf(s, 'first_deliverable_accepted').evidence).toMatch(/alone does not complete it/);
  });

  it('a failed coding run points at the run and its next task action, not at review', async () => {
    const proj = await project('failed-first');
    const t = Task.parse(
      (await alice.post(`/v1/projects/${proj}/tasks`, { title: 'Breaks' }, h).expect(201)).body,
    );
    await runTo(t.id, 'ready', 'running', 'failed');
    const r = await codingRun(t.id, proj, 'failed');
    await db.su.query(
      `UPDATE agent_runs SET failure_reason = 'model timed out', outcome = 'failed' WHERE id = $1`,
      [r],
    );
    const s = await setup(proj);
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'todo',
      // ADR-0133: the next permitted task action beside the failure; the run stays one link away.
      nextAction: {
        kind: 'retry_task',
        label: 'Move task to Ready',
        target: { type: 'task', id: t.id },
      },
      recovery: { kind: 'move_to_ready', taskId: t.id, failedRunId: r },
    });
    expect(stepOf(s, 'inspect_result').links[0]).toEqual({
      label: 'Inspect failed run',
      subject: { type: 'run', id: r },
    });
    expect(stepOf(s, 'inspect_result').evidence).toContain('model timed out');
    expect(stepOf(s, 'review_decision').state).toBe('waiting');
  });
});
