import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  FirstDeliverableResume,
  InvitationCreated,
  RunIntent,
  Task,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';

/**
 * ADR-0175: "Continue from this attempt" after a failed first coding run whose publication was
 * withheld. The checklist (and Home, from the same step) derives eligibility from the file-source
 * resolver (ADR-0161), says the final test outcome, and carries the attempt's run, terminal
 * sequence and manifest digest through the Ready transition into the run preview; the founder
 * confirms the start there and the start re-checks the pin. Real PostgreSQL with RLS, Keycloak
 * tokens and Temporal (no worker listens, so a started run stays queued: its pinned source is what
 * is checked).
 *
 * - Home → checklist → Ready → confirmed start, from a withheld attempt with an edit and a
 *   deletion: both reach the new run; two tabs make one transition and one start; an auditor and
 *   another tenant are refused.
 * - An unresolved publication and a damaged artifact: an explanation, no pin, no start from files.
 * - An intervening task change refuses the move; a newer attempt never replaces the chosen one.
 * - A waiting authorization is kept, with its terms (its own pinned files) shown.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
let coder = '';
let aliceId = '';
const BASE = 'c'.repeat(40);
const taskQueue = `setup-continue-${randomUUID()}`;
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
type Setup = ReturnType<typeof CodingSetup.parse>;
const inspectOf = (s: Setup) => {
  const x = s.steps.find((y) => y.key === 'inspect_result');
  if (!x) throw new Error('no inspect_result step');
  return x;
};
const setup = async (project: string, who = alice) =>
  CodingSetup.parse(
    (await who.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );
const version = async (taskId: string) =>
  (await q<{ version: number }>('SELECT version FROM tasks WHERE id = $1', [taskId]))[0]?.version ??
  -1;
const move = (taskId: string, v: number, who = alice) =>
  who
    .at(native.publicUrl)
    .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'continue' }, ifm(v));
const start = (
  taskId: string,
  startFrom: { runId: string; terminalSeq: number; manifestDigest: string },
  who = alice,
  headers = h,
) => who.post(`/v1/tasks/${taskId}/runs`, { agentId: coder, startFrom }, headers);
const runsOf = async (taskId: string) =>
  (await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [taskId])).map(
    (r) => r.id,
  );

const BASE_FILES = { 'src/value.mjs': "export const v = 'base';\n", 'README.md': 'fixture\n' };
const FINAL = "export const v = 'final';\n";

/** Runs `text` with the table's user triggers off (test database only). */
async function untriggered(table: string, text: string, values: unknown[]) {
  await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try {
    await q(text, values);
  } finally {
    await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  }
}

/** A fresh project with its own application and a verified GitHub repository. */
async function project(slug: string) {
  const projectId = (
    await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${p.company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${p.company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: projectId },
        h,
      )
      .expect(201)
  ).body.id as string;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repo, connection],
  );
  return { projectId, repo };
}

/** A coding task that failed (the database checks each move). */
async function failedTask(projectId: string, title: string, repositoryId: string) {
  const id = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${projectId}/tasks`,
          { title, description: 'Do it.', acceptanceCriteria: ['Done'], repositoryId },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  for (const s of ['ready', 'running', 'failed'])
    await q('UPDATE tasks SET state = $2 WHERE id = $1', [id, s]);
  return id;
}

/**
 * A failed attempt as the worker records it (superuser), `minutesAgo`: prepared at BASE, each
 * operation (content, or null to delete), then its final test failing with exit 1 and, per
 * `publication`, a withheld publication (settled), an authorized one never settled, or none.
 */
async function attempt(
  taskId: string,
  minutesAgo: number,
  ops: [string, string | null][],
  publication: 'withheld' | 'unresolved' | 'none' = 'withheld',
) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, failure_reason, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{workspace_read,workspace_write,workspace_delete,run_tests}',
            $5, 'failed', 'failed', 'The final tests did not pass, so nothing was published.',
            now() - make_interval(mins => $6), now() - make_interval(mins => $6),
            now() - make_interval(mins => $6) + interval '30 seconds'
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, coder, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, aliceId, minutesAgo],
  );
  const runId = r?.id ?? '';
  const ev = (seq: number, type: string, payload: unknown) =>
    q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
    );
  await ev(0, 'RUN_QUEUED', {});
  await ev(2, 'WORKSPACE_PREPARED', { baseSha: BASE, defaultBranch: 'main', files: 2 });
  let seq = 3;
  const arts: string[] = [];
  for (const [path, content] of ops) {
    if (content === null) {
      await ev(seq, 'TOOL_SUCCEEDED', {
        tool: 'workspace_delete',
        path,
        previous: fileRevision(BASE_FILES[path as keyof typeof BASE_FILES] ?? ''),
      });
    } else {
      const bytes = Buffer.from(content, 'utf8');
      const [a] = await q<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
         VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
        [tenant, p.company, sha(bytes), bytes.length, bytes, runId],
      );
      arts.push(a?.id ?? '');
      await ev(seq, 'TOOL_SUCCEEDED', {
        tool: 'workspace_write',
        path,
        artifactId: a?.id,
        sha256: sha(bytes),
      });
    }
    seq += 3;
  }
  const report = { outcome: 'failed', exitCode: 1, command: 'node --test' };
  await ev(seq, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    exitCode: 1,
    report,
    ...(publication === 'withheld' ? { publication: 'withheld' } : {}),
  });
  if (publication !== 'none')
    await untriggered(
      'run_effect_authorizations',
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name) VALUES ($1,$2,$3,$4,'publication','publish')`,
      [tenant, p.company, runId, seq],
    );
  if (publication === 'withheld')
    await ev(seq + 1, 'PUBLICATION_WITHHELD', { report, revision: sha('tree') });
  await ev(seq + 3, 'RUN_FAILED', { reason: 'tests did not pass' });
  return { runId, arts, terminalSeq: seq + 3 };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'setup-continue');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'setup-continue-other') };
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 10,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}SCA_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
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
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
          workerPoolId: null,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('continue a first deliverable from a withheld attempt (ADR-0175)', () => {
  it('Home → checklist → Ready → confirmed start: the edit and the deletion reach the new run', async () => {
    const { projectId, repo } = await project('continue-main');
    const t = await failedTask(projectId, 'Round to cents', repo);
    const a = await attempt(t, 30, [
      ['src/value.mjs', "export const v = 'draft';\n"],
      ['src/value.mjs', FINAL],
      ['README.md', null],
    ]);
    const v = await version(t);

    // Home names the same step, with the final test and the files that can be kept.
    const home = FirstDeliverableResume.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/first-deliverable?project=${projectId}`, h)
          .expect(200)
      ).body,
    );
    const homeStep = home.selected?.actionStep;
    expect(homeStep?.key).toBe('inspect_result');
    const pin = { runId: a.runId, terminalSeq: a.terminalSeq, manifestDigest: expect.any(String) };
    expect(homeStep?.recovery?.continueFrom).toMatchObject({
      runId: a.runId,
      eligible: true,
      refusal: null,
      withheld: true,
      files: 2,
      deletions: 1,
      pin,
      lastTest: { source: 'pre_publish', outcome: 'failed', exitCode: 1, afterLastWrite: true },
    });

    // The checklist: Continue from this attempt, through its own move to Ready.
    const step = inspectOf(await setup(projectId));
    expect(step).toMatchObject({
      nextAction: {
        kind: 'retry_task',
        label: 'Continue from this attempt',
        permitted: true,
        target: { type: 'task', id: t, agentId: coder, repositoryId: repo, startFrom: pin },
      },
      recovery: { kind: 'move_to_ready', taskVersion: v, failedRunId: a.runId },
    });
    expect(step.evidence).toContain('Its publication was withheld');
    expect(step.evidence).toContain('final test before publishing failed (exit 1)');
    expect(step.evidence).toContain('2 files (1 deleted) are recorded intact');
    const chosen = step.nextAction?.target.startFrom;
    if (!chosen) throw new Error('no pin');
    expect(chosen).toEqual(homeStep?.recovery?.continueFrom?.pin);

    // An auditor sees the same facts but may neither move nor start; another tenant sees nothing.
    const audit = inspectOf(await setup(projectId, carol));
    expect(audit.nextAction).toMatchObject({ kind: 'retry_task', permitted: false });
    expect(audit.recovery?.continueFrom?.pin).toEqual(chosen);
    await move(t, v, carol).expect(403);
    await bob.at(native.publicUrl).get(`/v1/projects/${projectId}/coding-setup`, bh).expect(404);
    // Reading created nothing; the checklist starts nothing.
    expect(await runsOf(t)).toEqual([a.runId]);

    // Two tabs submit the move: one transition.
    const moves = await Promise.all([move(t, v), move(t, v)]);
    expect(moves.map((m) => m.status).sort()).toEqual([200, 412]);

    // Back in Ready: the preview opens on the same attempt, pinned.
    const ready = inspectOf(await setup(projectId));
    expect(ready).toMatchObject({
      nextAction: {
        kind: 'start_run',
        label: 'Continue from this attempt',
        target: { type: 'task', id: t, agentId: coder, repositoryId: repo, startFrom: chosen },
      },
      recovery: { kind: 'start_run', taskState: 'ready' },
    });
    await start(t, chosen, carol).expect(403);
    await start(t, chosen, bob, bh).expect(404);
    expect(await runsOf(t)).toEqual([a.runId]);

    // Two tabs confirm the start: one run, from exactly that manifest.
    const starts = await Promise.all([start(t, chosen), start(t, chosen)]);
    expect(starts.map((s) => s.status).sort()).toEqual([202, 409]);
    const fresh = (await runsOf(t)).filter((id) => id !== a.runId);
    expect(fresh).toHaveLength(1);
    const [fs] = await q<{ source_run_id: string; manifest_digest: string; base_sha: string }>(
      'SELECT source_run_id, manifest_digest, base_sha FROM run_file_starts WHERE run_id = $1',
      [fresh[0]],
    );
    expect(fs).toEqual({
      source_run_id: a.runId,
      manifest_digest: chosen.manifestDigest,
      base_sha: BASE,
    });
    const files = await q<{ path: string; deleted: boolean; sha256: string }>(
      'SELECT path, deleted, sha256 FROM run_file_start_files WHERE run_id = $1 ORDER BY path',
      [fresh[0]],
    );
    expect(files).toEqual([
      { path: 'README.md', deleted: true, sha256: fileRevision(BASE_FILES['README.md']) },
      { path: 'src/value.mjs', deleted: false, sha256: sha(FINAL) },
    ]);
    // The new run is followed; the attempt stays in the history.
    const after = inspectOf(await setup(projectId));
    expect(after.nextAction).toMatchObject({ kind: 'inspect_run' });
    expect(after.recovery ?? null).toBeNull();
  });

  it('an unresolved publication and a damaged artifact: an explanation, never a start from files', async () => {
    const unresolved = await project('continue-unresolved');
    const t1 = await failedTask(unresolved.projectId, 'Unresolved', unresolved.repo);
    const a1 = await attempt(t1, 20, [['src/value.mjs', FINAL]], 'unresolved');
    const s1 = inspectOf(await setup(unresolved.projectId));
    expect(s1.recovery?.continueFrom).toMatchObject({
      runId: a1.runId,
      eligible: false,
      pin: null,
      withheld: false,
      refusal: { code: 'publication_unresolved' },
    });
    expect(s1.nextAction).toMatchObject({ kind: 'retry_task', label: 'Move task to Ready' });
    expect(s1.nextAction?.target.startFrom).toBeUndefined();
    expect(s1.evidence).toContain('what reached GitHub is unknown');

    const damaged = await project('continue-damaged');
    const t2 = await failedTask(damaged.projectId, 'Damaged', damaged.repo);
    const a2 = await attempt(t2, 20, [['src/value.mjs', FINAL]]);
    const shown = inspectOf(await setup(damaged.projectId)).nextAction?.target.startFrom;
    if (!shown) throw new Error('no pin');
    await move(t2, await version(t2)).expect(200);
    // The stored content changes after the founder was shown it.
    await untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
      a2.arts[0],
      Buffer.from("export const v = 'xxxxx';\n", 'utf8'),
    ]);
    const refused = await start(t2, shown).expect(409);
    expect(refused.body.code).toBe('file_start_unavailable');
    // Nothing started, clean or otherwise; the checklist now says why.
    expect(await runsOf(t2)).toEqual([a2.runId]);
    const s2 = inspectOf(await setup(damaged.projectId));
    expect(s2.recovery?.continueFrom).toMatchObject({
      eligible: false,
      pin: null,
      refusal: { code: 'digest_mismatch' },
    });
    expect(s2.nextAction).toMatchObject({ kind: 'start_run', label: 'Open the run preview' });
    expect(s2.nextAction?.target.startFrom).toBeUndefined();
  });

  it('an intervening task change refuses the move; a newer attempt never replaces the chosen one', async () => {
    const { projectId, repo } = await project('continue-changed');
    const t = await failedTask(projectId, 'Changed meanwhile', repo);
    const a = await attempt(t, 40, [
      ['src/value.mjs', FINAL],
      ['README.md', null],
    ]);
    const shown = inspectOf(await setup(projectId));
    const chosen = shown.nextAction?.target.startFrom;
    if (!chosen || !shown.recovery) throw new Error('no pin');
    // Someone edits the task in another tab: the move the checklist showed is refused.
    await alice
      .patch(
        `/v1/tasks/${t}`,
        { title: 'Changed meanwhile, renamed' },
        ifm(shown.recovery.taskVersion),
      )
      .expect(200);
    await move(t, shown.recovery.taskVersion).expect(412);
    expect(
      await q(
        `SELECT 1 FROM task_transitions WHERE task_id = $1 AND from_state = 'failed' AND to_state = 'ready'`,
        [t],
      ),
    ).toEqual([]);
    expect(await runsOf(t)).toEqual([a.runId]);

    // Re-read, moved, and then a newer attempt appears (another tab's run, also withheld).
    await move(t, await version(t)).expect(200);
    const newer = await attempt(t, 5, [['src/value.mjs', "export const v = 'other';\n"]]);
    const latest = inspectOf(await setup(projectId));
    expect(latest.recovery?.failedRunId).toBe(newer.runId);
    expect(latest.nextAction?.target.startFrom?.runId).toBe(newer.runId);
    // The founder's chosen pin still starts from the chosen attempt, not the newer one.
    await start(t, chosen).expect(202);
    const fresh = (await runsOf(t)).filter((id) => id !== a.runId && id !== newer.runId);
    expect(fresh).toHaveLength(1);
    const [fs] = await q<{ source_run_id: string }>(
      'SELECT source_run_id FROM run_file_starts WHERE run_id = $1',
      [fresh[0]],
    );
    expect(fs?.source_run_id).toBe(a.runId);
    expect(
      await q('SELECT path FROM run_file_start_files WHERE run_id = $1 ORDER BY path', [fresh[0]]),
    ).toEqual([{ path: 'README.md' }, { path: 'src/value.mjs' }]);
  });

  it('a stale pin (another terminal event or manifest) is refused with nothing started', async () => {
    const { projectId, repo } = await project('continue-stale');
    const t = await failedTask(projectId, 'Stale pin', repo);
    const a = await attempt(t, 10, [['src/value.mjs', FINAL]]);
    const chosen = inspectOf(await setup(projectId)).nextAction?.target.startFrom;
    if (!chosen) throw new Error('no pin');
    await move(t, await version(t)).expect(200);
    for (const bad of [
      { ...chosen, terminalSeq: chosen.terminalSeq + 1 },
      { ...chosen, manifestDigest: `sha256:${'0'.repeat(64)}` },
    ]) {
      const r = await start(t, bad).expect(412);
      expect(r.body.code).toBe('precondition_failed');
    }
    expect(await runsOf(t)).toEqual([a.runId]);
  });

  it('a waiting authorization is kept and its terms are shown', async () => {
    const { projectId, repo } = await project('continue-waiting');
    const t = await failedTask(projectId, 'Ship refunds', repo);
    const a = await attempt(t, 15, [['src/value.mjs', FINAL]]);
    // The pin as the checklist showed it, before the task came to wait for other work.
    const chosen = inspectOf(await setup(projectId)).recovery?.continueFrom?.pin;
    if (!chosen) throw new Error('no pin');
    const gate = Task.parse(
      (
        await alice
          .post(`/v1/projects/${projectId}/tasks`, { title: 'Agree policy' }, h)
          .expect(201)
      ).body,
    ).id;
    await alice
      .post(
        `/v1/tasks/${t}/dependencies`,
        { dependsOnTaskId: gate, reason: 'needs the policy' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const v = await version(t);
    const intent = RunIntent.parse(
      (
        await alice
          .put(
            `/v1/tasks/${t}/run-intent`,
            {
              agentId: coder,
              expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
              startFrom: chosen,
            },
            ifm(v),
          )
          .expect(200)
      ).body,
    );
    const s = inspectOf(await setup(projectId));
    expect(s).toMatchObject({
      nextAction: { kind: 'prepare_task', target: { type: 'task', id: gate } },
      recovery: {
        kind: 'await_authorization',
        permitted: false,
        authorization: { intentId: intent.id, current: true, startsFrom: chosen },
        continueFrom: { runId: a.runId, eligible: true, pin: chosen },
      },
    });
    expect(s.evidence).toContain('continues from this attempt’s files');
    expect(s.evidence).toContain(`expires ${intent.expiresAt.slice(0, 10)}`);
    // Reading the checklist (and Home) changes nothing: the authorization stays active.
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable?project=${projectId}`, h)
      .expect(200);
    const [row] = await q<{ state: string; task_version: number }>(
      'SELECT state, task_version FROM task_run_intents WHERE id = $1',
      [intent.id],
    );
    expect(row).toEqual({ state: 'active', task_version: v });
    expect(await runsOf(t)).toEqual([a.runId]);
  });
});
