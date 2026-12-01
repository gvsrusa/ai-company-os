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

/**
 * ADR-0170: "Start from these files when unblocked". A run intent pins an earlier attempt's
 * files (ADR-0161/0166): resolved at authorization with the direct start's checks, saved on the
 * intent (run, terminal sequence, manifest digest, base commit) and resolved again under the task
 * lock when the last blocker clears. Real PostgreSQL, Keycloak tokens and Temporal; no worker
 * listens on the task queue, so a started run stays queued (its pinned source is what is
 * checked).
 *
 * - An older attempt with an edit and a deletion; the two dependencies are cancelled at once:
 *   exactly one run, from that manifest (not the latest attempt, not a clean start).
 * - Expired authorization, changed task, revoked starter, damaged artifact, another task's
 *   source, an incompatible pool: the intent fails with its reason and leaves no run or dispatch.
 * - An intent without a pin starts clean, as before.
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
const taskQueue = `intent-file-source-${randomUUID()}`;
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
  who: ApiClient = rustDave,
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
/** Authorizes A's files, breaks something, cancels both gates: the intent fails with no run. */
async function failsWhenUnblocked(
  title: string,
  breakIt: (t: { taskId: string; a: { runId: string; arts: string[] } }) => Promise<void>,
  expected: { code: string; reason: RegExp },
) {
  const { gates, taskId } = await waitingTask(title);
  const a = await storedAttempt(taskId, 20, base, [['src/value.mjs', FINAL]]);
  const pin = await pinOf(a.runId);
  const intent = RunIntent.parse(
    (await authorize(taskId, (await detail(taskId)).task.version, pin).expect(200)).body,
  );
  expect(intent.startFrom).toMatchObject({ runId: a.runId, baseSha: base });
  await breakIt({ taskId, a });
  for (const g of gates) expect((await cancel(g)).status).toBe(200);
  const d = await detail(taskId);
  expect(d.runIntent, title).toMatchObject({
    id: intent.id,
    status: 'failed',
    failureCode: expected.code,
    runId: null,
  });
  expect(d.runIntent?.failureReason ?? '', title).toMatch(expected.reason);
  expect(await started(taskId, [a.runId]), title).toEqual({ runs: [], dispatches: 0 });
  return taskId;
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
  tenant = await createTenant(alice, 'intent-file-source');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'intent-file-source-other') };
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
  const ref = `env:${tenantSecretPrefix(tenant)}IFS_GH_TOKEN`;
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
        { url: 'https://github.com/acme/intents' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  repo = { id, s: repoStandIn('acme', 'intents', BASE_FILES) };
  base = execFileSync('git', ['-C', repo.s.dir, 'rev-parse', 'HEAD']).toString().trim();
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  repo?.s.remove();
});

describe('start from these files when unblocked (ADR-0170)', () => {
  it('an older attempt with an edit and a deletion; two dependencies cleared at once: one run from that manifest', async () => {
    const { gates, taskId } = await waitingTask('Round to cents');
    const a = await storedAttempt(taskId, 40, base, [
      ['src/value.mjs', "export const v = 'draft';\n"],
      ['src/value.mjs', FINAL],
      ['README.md', null],
    ]);
    const latest = await storedAttempt(taskId, 10, null, []);
    const pin = await pinOf(a.runId);
    // Stale: not the files shown (412); another tenant (404); an auditor (403). Nothing saved.
    const v = (await detail(taskId)).task.version;
    expect(
      (
        await authorize(taskId, v, { ...pin, manifestDigest: `sha256:${'0'.repeat(64)}` }).expect(
          412,
        )
      ).body.code,
    ).toBe('precondition_failed');
    await bob
      .put(
        `/v1/tasks/${taskId}/run-intent`,
        { agentId: hosted, expiresAt: inDays(3), startFrom: pin },
        { ...bh, 'If-Match': `"${v}"` },
      )
      .expect(404);
    await authorize(taskId, v, pin, carol).expect(403);
    // The latest attempt cannot be pinned (it never prepared a working copy).
    const r = await authorize(taskId, v, { ...pin, runId: latest.runId }).expect(409);
    expect(r.body.code).toBe('file_start_unavailable');
    expect((await detail(taskId)).runIntent).toBeNull();

    const intent = RunIntent.parse((await authorize(taskId, v, pin).expect(200)).body);
    expect(intent).toMatchObject({
      status: 'active',
      createdBy: daveId,
      startFrom: {
        runId: a.runId,
        terminalSeq: pin.terminalSeq,
        manifestDigest: pin.manifestDigest,
        baseSha: base,
      },
    });
    expect((await detail(taskId)).runIntent?.startFrom).toEqual(intent.startFrom);
    const [audit] = await q<{ m: Record<string, unknown> }>(
      `SELECT event_metadata AS m FROM audit_events WHERE action = 'task.run_intent.authorized' AND resource_id = $1`,
      [taskId],
    );
    expect(audit?.m.startsFrom).toMatchObject({ runId: a.runId, baseSha: base, files: 2 });

    // Both dependencies cleared at once.
    const both = await Promise.all(gates.map((g) => cancel(g)));
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    const s = await started(taskId, [a.runId, latest.runId]);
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
    const files = await q<{ path: string; deleted: boolean; sha256: string }>(
      'SELECT path, deleted, sha256 FROM run_file_start_files WHERE run_id = $1 ORDER BY path',
      [runId],
    );
    expect(files).toEqual([
      { path: 'README.md', deleted: true, sha256: fileRevision(BASE_FILES['README.md']) },
      { path: 'src/value.mjs', deleted: false, sha256: sha(FINAL) },
    ]);
    const [queued] = await q<{ payload: Record<string, unknown>; initiated_by: string }>(
      `SELECT e.payload, r.initiated_by FROM run_events e JOIN agent_runs r ON r.id = e.run_id
        WHERE e.run_id = $1 AND e.type = 'RUN_QUEUED'`,
      [runId],
    );
    expect(queued?.initiated_by).toBe(daveId);
    expect(queued?.payload).toMatchObject({
      runIntentId: intent.id,
      startsFrom: { runId: a.runId },
    });
    const d = await detail(taskId);
    expect(d.runIntent).toMatchObject({ id: intent.id, runId, startFrom: intent.startFrom });
    expect(['active', 'consumed']).toContain(d.runIntent?.status);
  });

  it('expired, changed task and revoked starter fail before the source is used', async () => {
    await failsWhenUnblocked(
      'Expired',
      async ({ taskId }) =>
        untriggered(
          'task_run_intents',
          `UPDATE task_run_intents SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE task_id = $1 AND state = 'active'`,
          [taskId],
        ),
      { code: 'expired', reason: /expired/ },
    );
    await failsWhenUnblocked(
      'Changed task',
      async ({ taskId }) => {
        await alice
          .patch(
            `/v1/tasks/${taskId}`,
            { title: 'Changed task, renamed' },
            ifm((await detail(taskId)).task.version),
          )
          .expect(200);
      },
      { code: 'task_changed', reason: /changed after the run was authorized/ },
    );
    await failsWhenUnblocked(
      'Revoked starter',
      async () => {
        await q(`UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`, [
          daveId,
          tenant,
        ]);
      },
      { code: 'author_not_allowed', reason: /can no longer start runs/ },
    ).finally(() =>
      q(`UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`, [
        daveId,
        tenant,
      ]),
    );
  });

  it('a damaged artifact and an incompatible pool fail the intent as the source, with no run', async () => {
    await failsWhenUnblocked(
      'Damaged artifact',
      async ({ a }) =>
        untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
          a.arts[0],
          Buffer.from("export const v = 'xxxxx';\n", 'utf8'),
        ]),
      { code: 'source_unavailable', reason: /does not match its recorded digest/ },
    );
    // A large attempt the platform worker could take; the employee then moves to a private pool
    // whose job cannot carry it.
    const { gates, taskId } = await waitingTask('Pool');
    const big = await storedAttempt(taskId, 15, base, [['data/big.txt', 'x'.repeat(1_000_000)]]);
    const intent = RunIntent.parse(
      (
        await authorize(taskId, (await detail(taskId)).task.version, await pinOf(big.runId)).expect(
          200,
        )
      ).body,
    );
    const [pool] = await q<{ id: string }>(
      `INSERT INTO worker_pools (tenant_id, company_id, name, task_queue, token_sha256, created_by)
       VALUES ($1,$2,'Private',$3,$4,$5) RETURNING id`,
      [tenant, p.company, `pool-${randomUUID()}`, sha(randomUUID()), aliceId],
    );
    const pinnedAgent = hosted;
    await untriggered('agents', 'UPDATE agents SET worker_pool_id = $2 WHERE id = $1', [
      pinnedAgent,
      pool?.id,
    ]);
    try {
      for (const g of gates) expect((await cancel(g)).status).toBe(200);
      const d = await detail(taskId);
      expect(d.runIntent).toMatchObject({
        id: intent.id,
        status: 'failed',
        failureCode: 'source_unavailable',
      });
      expect(d.runIntent?.failureReason).toMatch(/more than one private worker job can carry/);
      expect(await started(taskId, [big.runId])).toEqual({ runs: [], dispatches: 0 });
    } finally {
      await untriggered('agents', 'UPDATE agents SET worker_pool_id = NULL WHERE id = $1', [
        pinnedAgent,
      ]);
    }
  });

  it('another task’s source is refused at authorization and by the database', async () => {
    const { taskId } = await waitingTask('Mine');
    const other = await waitingTask('Theirs');
    const foreign = await storedAttempt(other.taskId, 5, base, [['src/value.mjs', FINAL]]);
    const pin = await pinOf(foreign.runId);
    const r = await authorize(taskId, (await detail(taskId)).task.version, pin).expect(404);
    expect(r.body.code).toBe('not_found');
    expect((await detail(taskId)).runIntent).toBeNull();
    // The composite key holds the source to the intent's own task.
    await expect(
      q(
        `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by,
                                       start_from_run_id, start_from_terminal_seq, start_from_manifest_digest, start_from_base_sha)
         SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3, $4, $5, $6, $7 FROM tasks WHERE id = $1`,
        [taskId, hosted, daveId, foreign.runId, pin.terminalSeq, pin.manifestDigest, base],
      ),
    ).rejects.toThrow(/task_run_intents_start_from_run/);
    // A partial pin is refused too.
    await expect(
      q(
        `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by, start_from_run_id)
         SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3, $4 FROM tasks WHERE id = $1`,
        [other.taskId, hosted, daveId, foreign.runId],
      ),
    ).rejects.toThrow(/task_run_intents_start_from_whole/);
    // The pin is a term of the authorization: the runtime role cannot change it.
    const pinned = RunIntent.parse(
      (await authorize(other.taskId, (await detail(other.taskId)).task.version, pin).expect(200))
        .body,
    );
    const rt = await import('pg').then(
      (m) => new m.default.Client({ connectionString: db.runtimeUrl }),
    );
    await rt.connect();
    try {
      await expect(
        rt.query(`UPDATE task_run_intents SET start_from_run_id = NULL WHERE id = $1`, [pinned.id]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await rt.end();
    }
  });

  it('an intent without a pin starts clean, as before', async () => {
    const { gates, taskId } = await waitingTask('Legacy');
    const a = await storedAttempt(taskId, 20, base, [['src/value.mjs', FINAL]]);
    const intent = RunIntent.parse(
      (await authorize(taskId, (await detail(taskId)).task.version).expect(200)).body,
    );
    expect(intent.startFrom).toBeNull();
    await Promise.all(gates.map((g) => cancel(g)));
    const s = await started(taskId, [a.runId]);
    expect(s.runs).toHaveLength(1);
    expect(await q('SELECT 1 FROM run_file_starts WHERE run_id = $1', [s.runs[0]])).toEqual([]);
  });
});
