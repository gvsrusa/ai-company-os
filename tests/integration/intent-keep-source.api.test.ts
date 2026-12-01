import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  RunFileStart,
  RunIntent,
  TaskDetail,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import {
  intentSourceInputs,
  keptSource,
  runIntentRequest,
  type SourceAnswer,
  type StoredSource,
} from '../../apps/web/src/app/run-terms.js';

/**
 * ADR-0180: Change and Renew keep the pending authorization's source. The authorization form's
 * own functions (run-terms: the stored source resolved again, the picker's inputs and the PUT
 * body) drive real API calls: real PostgreSQL, Keycloak tokens and Temporal; no worker listens on
 * the task queue, so a started run stays queued (its pinned source is what is checked).
 *
 * - An expiry-only renewal keeps the exact older attempt (not a newer one) and, at the final
 *   clearance, the run inherits its edit and deletion.
 * - A damaged artifact: the form refuses to send anything, the old intent stays intact, and the
 *   explicit replacement choices work; a deliberate clean start drops the source.
 * - A stale form (a teammate's replacement, a changed task) creates neither an intent nor a run.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member: authorizes
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
let hosted = '';
let aliceId = '';
let daveId = '';
let repo: { id: string; s: RepoStandIn };
let base = '';
const taskQueue = `intent-keep-source-${randomUUID()}`;
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

const BASE_FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'README.md': 'fixture\n',
};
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

/** A coding task waiting for two fresh open tasks. */
async function waitingTask(title: string) {
  const mk = async (t: string, repositoryId?: string) =>
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          {
            title: t,
            description: 'Do it.',
            acceptanceCriteria: ['Done'],
            ...(repositoryId ? { repositoryId } : {}),
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  const gates = [await mk(`First gate of ${title}`), await mk(`Second gate of ${title}`)];
  const taskId = await mk(title, repo.id);
  for (const g of gates)
    await alice
      .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: g, reason: 'needs it' }, h)
      .expect(201);
  return { gates, taskId };
}
const cancel = async (taskId: string) =>
  alice.post(
    `/v1/tasks/${taskId}/transitions`,
    { to: 'cancelled', reason: 'not needed' },
    ifm((await detail(taskId)).task.version),
  );

/**
 * A terminal attempt as stored (superuser), `minutesAgo`: prepared at `base` (none: failed
 * before preparing), then each operation in order (content, or null to delete the path).
 */
async function storedAttempt(
  taskId: string,
  minutesAgo: number,
  prepared: string | null,
  ops: [string, string | null][],
) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{workspace_read,workspace_write,workspace_delete}',
            $5, 'failed', 'budget_exhausted', now() - make_interval(mins => $6), now() - make_interval(mins => $6),
            now() - make_interval(mins => $6) + interval '30 seconds'
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, hosted, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, aliceId, minutesAgo],
  );
  const runId = r?.id ?? '';
  const ev = (seq: number, type: string, payload: unknown) =>
    q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
    );
  await ev(0, 'RUN_QUEUED', {});
  if (prepared)
    await ev(2, 'WORKSPACE_PREPARED', { baseSha: prepared, defaultBranch: 'main', files: 2 });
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
  await ev(seq, prepared ? 'BUDGET_EXHAUSTED' : 'RUN_FAILED', { reason: 'stopped' });
  return { runId, arts };
}

const pinOf = async (runId: string) => {
  const s = RunFileStart.parse(
    (await alice.get(`/v1/agent-runs/${runId}/file-start`, h).expect(200)).body,
  );
  expect(s.source.eligible, JSON.stringify(s.source.refusal)).toBe(true);
  return {
    runId,
    terminalSeq: s.source.terminal?.seq ?? -1,
    manifestDigest: s.source.manifestDigest ?? '',
  };
};
const authorize = (
  taskId: string,
  version: number,
  startFrom?: Awaited<ReturnType<typeof pinOf>>,
  who: ApiClient = dave,
) =>
  who.put(
    `/v1/tasks/${taskId}/run-intent`,
    { agentId: hosted, expiresAt: inDays(3), ...(startFrom ? { startFrom } : {}) },
    ifm(version),
  );
/** Runs of the task other than the stored attempts, and their dispatches. */
async function started(taskId: string, attempts: string[]) {
  const runs = await q<{ id: string }>(
    `SELECT id FROM agent_runs WHERE task_id = $1 AND NOT (id = ANY($2::uuid[])) ORDER BY created_at`,
    [taskId, attempts],
  );
  const [d] = await q<{ n: number }>(
    'SELECT count(*)::int AS n FROM run_dispatches WHERE task_id = $1',
    [taskId],
  );
  return { runs: runs.map((r) => r.id), dispatches: d?.n ?? 0 };
}
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'intent-keep-source');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'intent-keep-source-other') };
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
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
  const ref = `env:${tenantSecretPrefix(tenant)}IKS_GH_TOKEN`;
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
  hosted = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'hosted-engineer',
          name: 'Hosted engineer',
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
  const id = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/intents-kept' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  repo = { id, s: repoStandIn('acme', 'intents-kept', BASE_FILES) };
  base = execFileSync('git', ['-C', repo.s.dir, 'rev-parse', 'HEAD']).toString().trim();
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  repo?.s.remove();
});

/** What the form's picker learns about `runId`, as loadAttemptSourceAction answers it. */
async function answerFor(taskId: string, runId: string): Promise<SourceAnswer> {
  const r = await alice.get(`/v1/agent-runs/${runId}/file-start`, h);
  if (r.status !== 200) return { ok: false, error: 'This attempt could not be checked.' };
  const s = RunFileStart.parse(r.body);
  if (s.taskId !== taskId || s.runId !== runId)
    return { ok: false, error: 'This attempt could not be checked.' };
  return { ok: true, source: s.source };
}
/**
 * The authorization form as the task page renders it for the pending intent (Change, or Renew
 * when expired): its terms filled in, a new expiry, and the picker's hidden inputs for `choice`.
 */
function intentForm(
  pending: NonNullable<Awaited<ReturnType<typeof detail>>['runIntent']>,
  choice: Parameters<typeof intentSourceInputs>[0],
  expiresInDays = '7',
) {
  const fd = new FormData();
  fd.set('replacesIntentId', pending.id);
  fd.set('agentId', pending.agentId);
  fd.set('expiresInDays', expiresInDays);
  if (pending.testRepair) fd.set('testRepair', 'true');
  if (pending.publishOnlyIfGreen) fd.set('publishOnlyIfGreen', 'true');
  for (const [k, v] of intentSourceInputs(choice, pending.startFrom !== null)) fd.set(k, v);
  return fd;
}
/** Submits the form as setRunIntentAction does: refused locally, or the PUT's response. */
async function submit(taskId: string, version: number, fd: FormData, who: ApiClient = dave) {
  const req = runIntentRequest(fd, Date.now());
  if ('error' in req) return { refused: req.error } as const;
  const r = await who.put(`/v1/tasks/${taskId}/run-intent`, req.body, ifm(version));
  return { status: r.status, body: r.body as Record<string, unknown> } as const;
}
const expire = (taskId: string) =>
  untriggered(
    'task_run_intents',
    `UPDATE task_run_intents SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE task_id = $1 AND state = 'active'`,
    [taskId],
  );
const intentsOf = (taskId: string) =>
  q<{ id: string; state: string; start_from_run_id: string | null }>(
    'SELECT id, state, start_from_run_id FROM task_run_intents WHERE task_id = $1 ORDER BY created_at',
    [taskId],
  );

describe('Change and Renew keep the authorized source (ADR-0180)', () => {
  it('an expiry-only renewal keeps the older attempt, not a newer one, and the run inherits its edit and deletion', async () => {
    const { gates, taskId } = await waitingTask('Keep on renewal');
    const a = await storedAttempt(taskId, 40, base, [
      ['src/value.mjs', FINAL],
      ['README.md', null],
    ]);
    const pin = await pinOf(a.runId);
    const first = RunIntent.parse(
      (await authorize(taskId, (await detail(taskId)).task.version, pin).expect(200)).body,
    );
    // A newer eligible attempt appears while the task waits; the authorization then expires.
    const newer = await storedAttempt(taskId, 5, base, [
      ['src/value.mjs', "export const v = 'n';\n"],
    ]);
    await pinOf(newer.runId);
    await expire(taskId);
    const d = await detail(taskId);
    expect(d.runIntent).toMatchObject({ id: first.id, status: 'expired' });
    const stored: StoredSource | null = d.runIntent?.startFrom ?? null;
    expect(stored).toEqual(first.startFrom);
    if (!stored || !d.runIntent) throw new Error('setup');
    // The Renew form opens with the stored source resolved again: the older attempt, exactly.
    const choice = keptSource(stored, await answerFor(taskId, stored.runId), tenant);
    expect(choice).toMatchObject({ state: 'chosen', from: { runId: a.runId } });
    // Another tenant and an auditor cannot use the same form body.
    const req = runIntentRequest(intentForm(d.runIntent, choice), Date.now());
    if ('error' in req) throw new Error(req.error);
    expect(req.body.startFrom).toEqual(pin);
    await bob
      .put(`/v1/tasks/${taskId}/run-intent`, req.body, { ...bh, 'If-Match': `"${d.task.version}"` })
      .expect(404);
    await carol.put(`/v1/tasks/${taskId}/run-intent`, req.body, ifm(d.task.version)).expect(403);
    // Only the expiry changes.
    const r = await submit(taskId, d.task.version, intentForm(d.runIntent, choice));
    expect(r).toMatchObject({ status: 200 });
    const renewed = RunIntent.parse('body' in r ? r.body : {});
    expect(renewed.id).not.toBe(first.id);
    expect(renewed.startFrom).toEqual(first.startFrom);
    expect(renewed).toMatchObject({
      agentId: hosted,
      createdBy: daveId,
      testRepair: false,
      publishOnlyIfGreen: false,
    });
    expect(await intentsOf(taskId)).toEqual([
      { id: first.id, state: 'cancelled', start_from_run_id: a.runId },
      { id: renewed.id, state: 'active', start_from_run_id: a.runId },
    ]);
    // Final dependency clearance: one run, from the older attempt's exact manifest.
    for (const g of gates) expect((await cancel(g)).status).toBe(200);
    const s = await started(taskId, [a.runId, newer.runId]);
    expect(s).toEqual({ runs: [expect.any(String)], dispatches: 1 });
    const runId = s.runs[0] ?? '';
    const [fs] = await q<{ source_run_id: string; manifest_digest: string; base_sha: string }>(
      'SELECT source_run_id, manifest_digest, base_sha FROM run_file_starts WHERE run_id = $1',
      [runId],
    );
    expect(fs).toEqual({
      source_run_id: a.runId,
      manifest_digest: pin.manifestDigest,
      base_sha: base,
    });
    expect(
      await q<{ path: string; deleted: boolean; sha256: string }>(
        'SELECT path, deleted, sha256 FROM run_file_start_files WHERE run_id = $1 ORDER BY path',
        [runId],
      ),
    ).toEqual([
      { path: 'README.md', deleted: true, sha256: fileRevision(BASE_FILES['README.md']) },
      { path: 'src/value.mjs', deleted: false, sha256: sha(FINAL) },
    ]);
    expect((await detail(taskId)).runIntent).toMatchObject({ id: renewed.id, runId });
  });

  it('a damaged artifact: nothing is sent and the old intent stays; the explicit replacements work', async () => {
    const { gates, taskId } = await waitingTask('Damaged on change');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const pin = await pinOf(a.runId);
    const first = RunIntent.parse(
      (await authorize(taskId, (await detail(taskId)).task.version, pin).expect(200)).body,
    );
    await untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
      a.arts[0],
      Buffer.from("export const v = 'xxxxx';\n", 'utf8'),
    ]);
    const d = await detail(taskId);
    const stored = d.runIntent?.startFrom;
    if (!stored || !d.runIntent) throw new Error('setup');
    const choice = keptSource(stored, await answerFor(taskId, stored.runId), tenant);
    expect(choice).toMatchObject({ state: 'refused', runId: a.runId });
    expect(choice.state === 'refused' ? choice.message : '').toMatch(
      /does not match its recorded digest.*current authorization is unchanged/,
    );
    // The form refuses locally (no request); the same pin sent anyway is refused by the API.
    const local = await submit(taskId, d.task.version, intentForm(d.runIntent, choice));
    expect(local).toMatchObject({ refused: expect.stringMatching(/cannot be used/) });
    const direct = await dave
      .put(
        `/v1/tasks/${taskId}/run-intent`,
        { agentId: hosted, expiresAt: inDays(7), startFrom: pin, replacesIntentId: first.id },
        ifm(d.task.version),
      )
      .expect(409);
    expect(direct.body.code).toBe('file_start_unavailable');
    // A tampered form that confirms neither the source nor a clean start sends nothing either.
    const bare = intentForm(d.runIntent, { state: 'none' });
    bare.delete('startClean');
    expect(await submit(taskId, d.task.version, bare)).toMatchObject({
      refused: expect.stringMatching(/were not confirmed/),
    });
    expect(await intentsOf(taskId)).toEqual([
      { id: first.id, state: 'active', start_from_run_id: a.runId },
    ]);
    expect((await detail(taskId)).runIntent).toMatchObject({
      id: first.id,
      status: 'active',
      startFrom: first.startFrom,
    });
    // Explicit replacement: a deliberate clean start.
    const clean = await submit(
      taskId,
      d.task.version,
      intentForm(d.runIntent, { state: 'none' }, '3'),
    );
    expect(clean).toMatchObject({ status: 200, body: { startFrom: null } });
    for (const g of gates) expect((await cancel(g)).status).toBe(200);
    const s = await started(taskId, [a.runId]);
    expect(s).toEqual({ runs: [expect.any(String)], dispatches: 1 });
    expect(await q('SELECT 1 FROM run_file_starts WHERE run_id = $1', [s.runs[0]])).toEqual([]);
  });

  it('a deliberate clean start on Change drops a healthy source', async () => {
    const { taskId } = await waitingTask('Clean on change');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const first = RunIntent.parse(
      (
        await authorize(taskId, (await detail(taskId)).task.version, await pinOf(a.runId)).expect(
          200,
        )
      ).body,
    );
    const d = await detail(taskId);
    const stored = d.runIntent?.startFrom;
    if (!stored || !d.runIntent) throw new Error('setup');
    expect(keptSource(stored, await answerFor(taskId, stored.runId), tenant).state).toBe('chosen');
    // "Start clean instead".
    const fd = intentForm(d.runIntent, { state: 'none' });
    expect(fd.get('startClean')).toBe('1');
    const r = await submit(taskId, d.task.version, fd);
    expect(r).toMatchObject({ status: 200, body: { startFrom: null } });
    expect(await intentsOf(taskId)).toEqual([
      { id: first.id, state: 'cancelled', start_from_run_id: a.runId },
      { id: expect.any(String), state: 'active', start_from_run_id: null },
    ]);
  });

  it('a stale form (a teammate replaced the intent, or the task changed) creates neither an intent nor a run', async () => {
    const { gates, taskId } = await waitingTask('Concurrent change');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    await authorize(taskId, (await detail(taskId)).task.version, await pinOf(a.runId)).expect(200);
    const d = await detail(taskId);
    const stored = d.runIntent?.startFrom;
    if (!stored || !d.runIntent) throw new Error('setup');
    const choice = keptSource(stored, await answerFor(taskId, stored.runId), tenant);
    // Two tabs open the same Change form; both keep the source with different expiries.
    const [x, y] = await Promise.all([
      submit(taskId, d.task.version, intentForm(d.runIntent, choice, '1')),
      submit(taskId, d.task.version, intentForm(d.runIntent, choice, '7'), alice),
    ]);
    const statuses = [x, y].map((v) => ('status' in v ? v.status : 0)).sort();
    expect(statuses).toEqual([200, 412]);
    const after = await intentsOf(taskId);
    expect(after.filter((i) => i.state === 'active')).toHaveLength(1);
    expect(after).toHaveLength(2);
    // The losing tab tries again with what it saw: refused, nothing new.
    expect(await submit(taskId, d.task.version, intentForm(d.runIntent, choice))).toMatchObject({
      status: 412,
    });
    expect(await intentsOf(taskId)).toEqual(after);
    // The task changes; a form opened before it (old version) is refused too.
    const fresh = await detail(taskId);
    if (!fresh.runIntent) throw new Error('setup');
    await alice
      .patch(
        `/v1/tasks/${taskId}`,
        { title: 'Concurrent change, renamed' },
        ifm(fresh.task.version),
      )
      .expect(200);
    const stale = await submit(taskId, fresh.task.version, intentForm(fresh.runIntent, choice));
    expect(stale).toMatchObject({ status: 412 });
    expect((await intentsOf(taskId)).length).toBe(after.length);
    // No run started from any of it, even once the dependencies clear.
    for (const g of gates) await cancel(g);
    expect(await started(taskId, [a.runId])).toEqual({ runs: [], dispatches: 0 });
  });
});
