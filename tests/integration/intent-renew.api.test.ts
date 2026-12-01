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
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { renewIntentRequest } from '../../apps/web/src/app/run-terms.js';

/**
 * ADR-0190: Renew changes only the expiry. The Renew form's own function (run-terms
 * renewIntentRequest) and direct API calls drive real PostgreSQL, Keycloak tokens and Temporal;
 * no worker listens on the task queue, so a started run stays queued (its pinned terms are what
 * is checked).
 *
 * - All three terms on and a pinned earlier attempt: the successor and, once the blocker clears,
 *   the run carry them exactly (form and API).
 * - An ineligible source or a term the employee can no longer meet: refused with the reason,
 *   nothing renewed, nothing started.
 * - Races against cancellation, replacement and consumption; a stale task version or intent.
 * - Negative paths: another tenant (404), an auditor (403), an expiry out of range (400).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustDave: ApiClient;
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
const taskQueue = `intent-renew-${randomUUID()}`;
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
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustDave = client(native.publicUrl, 'dave@alpha.test');
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'intent-renew');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'intent-renew-other') };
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
  const ref = `env:${tenantSecretPrefix(tenant)}IRN_GH_TOKEN`;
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
        { url: 'https://github.com/acme/intents-renewed' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  repo = { id, s: repoStandIn('acme', 'intents-renewed', BASE_FILES) };
  base = execFileSync('git', ['-C', repo.s.dir, 'rev-parse', 'HEAD']).toString().trim();
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  repo?.s.remove();
});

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

const TERMS = { testRepair: true, publishOnlyIfGreen: true, repositoryChangeRequired: true };
/** Authorizes the hosted engineer with all three terms and `startFrom`. */
const authorizeAll = async (taskId: string, startFrom: Awaited<ReturnType<typeof pinOf>>) =>
  RunIntent.parse(
    (
      await dave
        .put(
          `/v1/tasks/${taskId}/run-intent`,
          { agentId: hosted, expiresAt: inDays(3), ...TERMS, startFrom },
          ifm((await detail(taskId)).task.version),
        )
        .expect(200)
    ).body,
  );
/** The Renew form as the task page renders it (the pending intent, an expiry). */
function renewForm(intentId: string, expiresInDays = '7') {
  const fd = new FormData();
  fd.set('intentId', intentId);
  fd.set('expiresInDays', expiresInDays);
  return fd;
}
/** Submits the Renew form as renewRunIntentAction does. */
const renewVia = (taskId: string, version: number, fd: FormData, who: ApiClient = rustDave) =>
  who.post(
    `/v1/tasks/${taskId}/run-intent/renew`,
    renewIntentRequest(fd, Date.now()),
    ifm(version),
  );
const renew = (taskId: string, version: number, intentId: string, who: ApiClient = rustDave) =>
  who.post(
    `/v1/tasks/${taskId}/run-intent/renew`,
    { intentId, expiresAt: inDays(2) },
    ifm(version),
  );
const runTerms = (runId: string) =>
  q<{
    agent_id: string;
    test_repair: boolean;
    publish_only_if_green: boolean;
    repository_change_required: boolean;
  }>(
    'SELECT agent_id, test_repair, publish_only_if_green, repository_change_required FROM agent_runs WHERE id = $1',
    [runId],
  );
const fileStartOf = (runId: string) =>
  q<{ source_run_id: string; manifest_digest: string; base_sha: string }>(
    'SELECT source_run_id, manifest_digest, base_sha FROM run_file_starts WHERE run_id = $1',
    [runId],
  );

describe('Renew changes only the expiry (ADR-0190)', () => {
  it('the form renews an expired authorization with all three terms and the pinned attempt; the run carries them', async () => {
    const { gates, taskId } = await waitingTask('Renew all terms by form');
    const older = await storedAttempt(taskId, 40, base, [['src/value.mjs', FINAL]]);
    const pin = await pinOf(older.runId);
    const first = await authorizeAll(taskId, pin);
    // A newer eligible attempt appears; the authorization then expires.
    const newer = await storedAttempt(taskId, 5, base, [['README.md', 'newer\n']]);
    await pinOf(newer.runId);
    await expire(taskId);
    const d = await detail(taskId);
    expect(d.runIntent).toMatchObject({ id: first.id, status: 'expired' });
    // The Renew form sends the intent and an expiry, nothing else.
    const body = renewIntentRequest(renewForm(first.id), Date.now());
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'intentId']);
    const r = await renewVia(taskId, d.task.version, renewForm(first.id)).expect(200);
    const renewed = RunIntent.parse(r.body);
    expect(renewed.id).not.toBe(first.id);
    expect(renewed).toMatchObject({
      status: 'active',
      agentId: hosted,
      createdBy: daveId,
      taskVersion: d.task.version,
      ...TERMS,
      startFrom: first.startFrom,
    });
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(await intentsOf(taskId)).toEqual([
      { id: first.id, state: 'cancelled', start_from_run_id: older.runId },
      { id: renewed.id, state: 'active', start_from_run_id: older.runId },
    ]);
    const [audit] = await q<{ meta: Record<string, unknown> }>(
      `SELECT event_metadata AS meta FROM audit_events WHERE action = 'task.run_intent.authorized' AND event_metadata->>'intentId' = $1`,
      [renewed.id],
    );
    expect(audit?.meta).toMatchObject({ replacesIntentId: first.id, renewal: true });
    // The blocker clears: one run, with every term and the older attempt's exact files.
    for (const g of gates) expect((await cancel(g)).status).toBe(200);
    const s = await started(taskId, [older.runId, newer.runId]);
    expect(s).toEqual({ runs: [expect.any(String)], dispatches: 1 });
    const runId = s.runs[0] ?? '';
    expect(await runTerms(runId)).toEqual([
      {
        agent_id: hosted,
        test_repair: true,
        publish_only_if_green: true,
        repository_change_required: true,
      },
    ]);
    expect(await fileStartOf(runId)).toEqual([
      { source_run_id: older.runId, manifest_digest: pin.manifestDigest, base_sha: base },
    ]);
  });

  it('the API renews an active authorization the same way', async () => {
    const { gates, taskId } = await waitingTask('Renew all terms by API');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const pin = await pinOf(a.runId);
    const first = await authorizeAll(taskId, pin);
    const v = (await detail(taskId)).task.version;
    // Negative paths first: nothing is renewed.
    await client(native.publicUrl, 'bob@beta.test')
      .post(
        `/v1/tasks/${taskId}/run-intent/renew`,
        { intentId: first.id, expiresAt: inDays(2) },
        { ...bh, 'If-Match': `"${v}"` },
      )
      .expect(404);
    await renew(taskId, v, first.id, client(native.publicUrl, 'carol@alpha.test')).expect(403);
    await rustDave
      .post(
        `/v1/tasks/${taskId}/run-intent/renew`,
        { intentId: first.id, expiresAt: inDays(9) },
        ifm(v),
      )
      .expect(400);
    await rustDave
      .post(
        `/v1/tasks/${taskId}/run-intent/renew`,
        { intentId: first.id, expiresAt: inDays(2), agentId: hosted },
        ifm(v),
      )
      .expect(400);
    await rustDave
      .post(`/v1/tasks/${taskId}/run-intent/renew`, { intentId: first.id, expiresAt: inDays(2) }, h)
      .expect(428);
    expect((await renew(taskId, v, randomUUID()).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    expect(await intentsOf(taskId)).toHaveLength(1);
    const renewed = RunIntent.parse((await renew(taskId, v, first.id).expect(200)).body);
    expect(renewed).toMatchObject({ ...TERMS, agentId: hosted, startFrom: first.startFrom });
    // The renewed intent's id is now the one to name; the old one is stale.
    expect((await renew(taskId, v, first.id).expect(412)).body.code).toBe('precondition_failed');
    for (const g of gates) expect((await cancel(g)).status).toBe(200);
    const s = await started(taskId, [a.runId]);
    expect(s).toEqual({ runs: [expect.any(String)], dispatches: 1 });
    expect(await runTerms(s.runs[0] ?? '')).toEqual([
      {
        agent_id: hosted,
        test_repair: true,
        publish_only_if_green: true,
        repository_change_required: true,
      },
    ]);
    expect(await fileStartOf(s.runs[0] ?? '')).toEqual([
      { source_run_id: a.runId, manifest_digest: pin.manifestDigest, base_sha: base },
    ]);
  });

  it('an ineligible source leaves no successor and starts no run', async () => {
    const { gates, taskId } = await waitingTask('Renew with a damaged source');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const first = await authorizeAll(taskId, await pinOf(a.runId));
    await untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
      a.arts[0],
      Buffer.from("export const v = 'xxxxx';\n", 'utf8'),
    ]);
    const v = (await detail(taskId)).task.version;
    const r = await renewVia(taskId, v, renewForm(first.id)).expect(409);
    expect(r.body).toMatchObject({
      code: 'file_start_unavailable',
      errors: [{ path: 'startFrom' }],
    });
    expect(r.body.detail).toMatch(/nothing was renewed\. Use Change/);
    expect(await intentsOf(taskId)).toEqual([
      { id: first.id, state: 'active', start_from_run_id: a.runId },
    ]);
    // Repaired, the authorization that was never renewed is the one used at clearance.
    await untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
      a.arts[0],
      Buffer.from(FINAL, 'utf8'),
    ]);
    for (const g of gates) expect((await cancel(g)).status).toBe(200);
    const s = await started(taskId, [a.runId]);
    expect(s.runs).toHaveLength(1);
    expect((await intentsOf(taskId)).length).toBe(1);
  });

  it('a term the employee can no longer meet is explained; restoring it renews', async () => {
    const { taskId } = await waitingTask('Renew after a tool change');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const first = await authorizeAll(taskId, await pinOf(a.runId));
    const agent = async () =>
      (await alice.get(`/v1/agents/${hosted}`, h).expect(200)).body as { version: number };
    const tools = (allowedTools: string[]) =>
      agent().then((ag) =>
        alice.patch(`/v1/agents/${hosted}`, { allowedTools }, ifm(ag.version)).expect(200),
      );
    await tools(['workspace_read', 'workspace_list', 'run_tests']);
    try {
      const v = (await detail(taskId)).task.version;
      const r = await renew(taskId, v, first.id).expect(409);
      expect(r.body).toMatchObject({
        code: 'repository_change_unavailable',
        errors: [{ path: 'repositoryChangeRequired' }],
      });
      expect(r.body.detail).toMatch(/may write workspace files.*Use Change/);
      expect(await intentsOf(taskId)).toHaveLength(1);
    } finally {
      await tools(['workspace_read', 'workspace_write', 'workspace_list', 'run_tests']);
    }
    const v = (await detail(taskId)).task.version;
    expect(RunIntent.parse((await renew(taskId, v, first.id).expect(200)).body)).toMatchObject(
      TERMS,
    );
  });

  it('races: cancellation, replacement and consumption never leave two pending or an extra run', async () => {
    // Cancellation.
    {
      const { taskId } = await waitingTask('Renew vs cancel');
      const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
      const first = await authorizeAll(taskId, await pinOf(a.runId));
      const v = (await detail(taskId)).task.version;
      const [rn, cn] = await Promise.all([
        renew(taskId, v, first.id),
        dave.delete(`/v1/tasks/${taskId}/run-intent`, h),
      ]);
      const rows = await intentsOf(taskId);
      const active = rows.filter((i) => i.state === 'active');
      if (rn.status === 412) {
        // Cancelled first: no successor.
        expect(cn.status).toBe(200);
        expect(rows).toHaveLength(1);
        expect(active).toEqual([]);
      } else {
        // Renewed first: the cancellation either found the successor or (it waited on the
        // replaced row) nothing it could cancel; never two pending.
        expect(rn.status).toBe(200);
        expect(rows).toHaveLength(2);
        expect(active).toHaveLength(cn.status === 200 ? 0 : 1);
        if (cn.status !== 200) expect(cn.status).toBe(404);
      }
    }
    // Replacement (a deliberate change in another tab).
    {
      const { taskId } = await waitingTask('Renew vs change');
      const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
      const first = await authorizeAll(taskId, await pinOf(a.runId));
      const v = (await detail(taskId)).task.version;
      const [rn, ch] = await Promise.all([
        renew(taskId, v, first.id),
        alice.put(
          `/v1/tasks/${taskId}/run-intent`,
          { agentId: hosted, expiresAt: inDays(1), replacesIntentId: first.id },
          ifm(v),
        ),
      ]);
      expect([rn.status, ch.status].sort()).toEqual([200, 412]);
      const rows = await intentsOf(taskId);
      expect(rows).toHaveLength(2);
      expect(rows.filter((i) => i.state === 'active')).toHaveLength(1);
    }
    // Consumption: the last blocker clears while the renewal is sent.
    {
      const { gates, taskId } = await waitingTask('Renew vs clearance');
      const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
      const first = await authorizeAll(taskId, await pinOf(a.runId));
      const [g1, g2] = gates;
      expect((await cancel(g1 ?? '')).status).toBe(200);
      const v = (await detail(taskId)).task.version;
      const [rn, cl] = await Promise.all([renew(taskId, v, first.id), cancel(g2 ?? '')]);
      expect(cl.status).toBe(200);
      const rows = await intentsOf(taskId);
      if (rn.status === 200) expect(rows).toHaveLength(2);
      else {
        // Used first: no successor, and the 412 says so.
        expect(rn.status).toBe(412);
        expect(rows).toHaveLength(1);
      }
      const s = await started(taskId, [a.runId]);
      expect(s).toEqual({ runs: [expect.any(String)], dispatches: 1 });
      expect(await runTerms(s.runs[0] ?? '')).toEqual([
        {
          agent_id: hosted,
          test_repair: true,
          publish_only_if_green: true,
          repository_change_required: true,
        },
      ]);
    }
  });

  it('a stale task version is refused and leaves no successor', async () => {
    const { gates, taskId } = await waitingTask('Renew a changed task');
    const a = await storedAttempt(taskId, 30, base, [['src/value.mjs', FINAL]]);
    const first = await authorizeAll(taskId, await pinOf(a.runId));
    const v = (await detail(taskId)).task.version;
    await alice.patch(`/v1/tasks/${taskId}`, { title: 'Renew a changed task, renamed' }, ifm(v));
    expect((await renewVia(taskId, v, renewForm(first.id)).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    const rows = await intentsOf(taskId);
    expect(rows.filter((i) => i.state === 'active' && i.id !== first.id)).toEqual([]);
    expect(rows).toHaveLength(1);
    for (const g of gates) await cancel(g);
    expect(await started(taskId, [a.runId])).toEqual({ runs: [], dispatches: 0 });
  });
});
