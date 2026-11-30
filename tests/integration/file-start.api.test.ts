import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunFileStart,
  RunFilesWritten,
  RunPreview,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ChatMessage } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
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
 * ADR-0161: "Start from these files". With real PostgreSQL, Keycloak tokens, Temporal, the
 * platform worker, a real git repository behind a GitHub stand-in and the real Docker sandbox:
 *
 * 1. A clean run writes one file twice and another once, tests, and exhausts its budget (no
 *    pull request). A fresh run of the same task started from it prepares the attempt's original
 *    base (not the moved head), holds exactly the attempt's final bytes, adds its own edit, runs
 *    its own pre-publication test and publishes all of it. Its source and inherited files are
 *    recorded; the reviewer can tell inherited files from later edits.
 * 2. Two concurrent starts from the same attempt: exactly one run.
 * 3. Refused before anything is dispatched: another task's or tenant's run (404), a role that
 *    cannot start runs (403), a manifest or terminal event other than the one shown (412), and an
 *    attempt with a missing artifact, a digest mismatch, an unresolved publication, a pull
 *    request, a changed task repository, or files too large for the employee's private pool.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor (reads, cannot start)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `file-start-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();
let stopPool: () => Promise<void> = async () => undefined;
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

let script: (
  step: number,
  messages: ChatMessage[],
) => ReturnType<ConstructorParameters<typeof ScriptedModel>[0]> = () => ({ content: 'nothing' });
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script(messages.filter((m) => m.role === 'assistant').length, messages),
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

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const runsOf = async (taskId: string) =>
  (
    await q<{ n: number }>('SELECT count(*)::int AS n FROM agent_runs WHERE task_id = $1', [taskId])
  )[0]!.n;

const VALUE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'final'));",
  '',
].join('\n');
const BASE_FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': VALUE_TEST,
  'README.md': 'fixture\n',
};
const DRAFT = "export const v = 'draft';\n";
const FINAL = "export const v = 'final';\n";
const NOTES = 'Rounding notes: keep cents.\n';
const EXTRA = 'export const extra = 1;\n';

async function repository(name: string) {
  const id = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: `https://github.com/acme/${name}` },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, BASE_FILES);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}

async function agent(slug: string, workerPoolId: string | null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function readyTask(repositoryId: string, title: string) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      { title, description: 'Change it.', acceptanceCriteria: ['Tests pass'], repositoryId },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

/** A failed task goes back to Ready (the failed-run checklist's Retry). */
async function retry(taskId: string) {
  const t = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body.task as {
    state: string;
    version: number;
  };
  if (t.state === 'ready') return;
  await alice
    .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'start again' }, ifm(t.version))
    .expect(200);
}

const finished = (runId: string) =>
  waitForRun(
    alice,
    tenant,
    runId,
    (r) => r.state !== 'queued' && r.state !== 'running',
    240_000,
  ).then((r) => AgentRun.parse(r));
const fileStart = async (runId: string, c: ApiClient = alice) =>
  RunFileStart.parse(
    await compareApiRead(
      client(native.publicUrl, c === alice ? 'alice@alpha.test' : 'carol@alpha.test'),
      c,
      `/v1/agent-runs/${runId}/file-start`,
      h,
    ),
  );
const startFrom = (s: ReturnType<typeof RunFileStart.parse>) => ({
  runId: s.runId,
  terminalSeq: s.source.terminal!.seq,
  manifestDigest: s.source.manifestDigest!,
});

/** A terminal attempt arranged as stored (superuser): prepared at `base`, `writes` in order. */
async function storedAttempt(
  taskId: string,
  agentId: string,
  base: string,
  writes: [string, string | Buffer][],
) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{workspace_read,workspace_write}',
            $5, 'failed', 'budget_exhausted', now() - interval '3 minutes', now() - interval '2 minutes', now()
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, agentId, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
  );
  const runId = r!.id;
  const ev = (seq: number, type: string, payload: unknown) =>
    q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
    );
  await ev(0, 'RUN_QUEUED', {});
  await ev(2, 'WORKSPACE_PREPARED', { baseSha: base, defaultBranch: 'main', files: 3 });
  let seq = 3;
  const arts: string[] = [];
  for (const [path, content] of writes) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const [a] = await q<{ id: string }>(
      `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
       VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
      [tenant, p.company, sha(bytes), bytes.length, bytes, runId],
    );
    arts.push(a!.id);
    await ev(seq, 'TOOL_SUCCEEDED', {
      tool: 'workspace_write',
      path,
      artifactId: a!.id,
      sha256: sha(bytes),
    });
    seq += 3;
  }
  await ev(seq, 'BUDGET_EXHAUSTED', { reason: 'max steps' });
  return { runId, arts };
}

/** Runs `sql` with the table's user triggers off (test database only), then turns them on. */
async function untriggered(table: string, text: string, values: unknown[]) {
  await q(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try {
    await q(text, values);
  } finally {
    await q(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'file-start-tenant');
  bobTenant = await createTenant(bob, 'file-start-other');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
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
  const ref = `env:${tenantSecretPrefix(tenant)}FS_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-engineer', null);
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  ids.poolToken = pool.token!;
  ids.pooled = await agent('pool-engineer', pool.id);
  // An in-process private worker over the HTTPS job protocol.
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  const poolClient = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: pool.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => modelFor(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = poolClient.run();
  stopPool = async () => {
    poolClient.stop();
    await running;
  };
}, 180_000);

afterAll(async () => {
  await stopPool().catch(() => undefined);
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('start a fresh run from an unpublished attempt (ADR-0161)', () => {
  let r1: { id: string; s: RepoStandIn };
  let task = '';
  let attempt = '';
  let base = '';
  let moved = '';
  let source: ReturnType<typeof RunFileStart.parse>;
  let fresh = '';

  it('a clean run writes twice to one file and once to another, tests, and exhausts its budget', async () => {
    r1 = await repository('ledger');
    task = await readyTask(r1.id, 'Round to cents');
    script = (step) =>
      step === 0
        ? {
            toolCalls: [
              call('workspace_write', {
                path: 'src/value.mjs',
                content: DRAFT,
                revision: sha(BASE_FILES['src/value.mjs']),
              }),
            ],
          }
        : step === 1
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/value.mjs',
                  content: FINAL,
                  revision: sha(DRAFT),
                }),
              ],
            }
          : {
              toolCalls: [
                call('workspace_write', { path: 'docs/notes.md', content: NOTES }),
                call('run_tests'),
              ],
            };
    attempt = AgentRun.parse(
      (await rustAlice.post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted }, h).expect(202)).body,
    ).id;
    const done = await finished(attempt);
    expect(done.outcome).toBe('budget_exhausted');
    const ev = await eventsOf(attempt);
    base = ev.find((e) => e.type === 'WORKSPACE_PREPARED')!.payload.baseSha as string;
    expect(ev.some((e) => e.type === 'PR_OPENED')).toBe(false);
    // The default branch moves on after the attempt: the fresh run must not start there.
    moved = r1.s.root.commit('acme', 'ledger', { 'README.md': 'moved on\n' });
    expect(moved).not.toBe(base);
    await retry(task);
  }, 300_000);

  it('shows the recorded base, the final changed paths and the last test result', async () => {
    source = await fileStart(attempt);
    expect(source.source.eligible).toBe(true);
    expect(source.source.refusal).toBeNull();
    expect(source.source.baseSha).toBe(base);
    expect(source.source.terminal?.type).toBe('BUDGET_EXHAUSTED');
    expect(source.source.files.map((f) => [f.path, f.sha256, f.writes])).toEqual([
      ['src/value.mjs', sha(FINAL), 2],
      ['docs/notes.md', sha(NOTES), 1],
    ]);
    expect(source.source.totalBytes).toBe(Buffer.byteLength(FINAL) + Buffer.byteLength(NOTES));
    expect(source.source.lastTest).toMatchObject({ source: 'run_tests', outcome: 'passed' });
    expect(source.source.lastTest?.afterLastWrite).toBe(true);
    expect(source.startedFrom).toBeNull();
    // The auditor reads it too; another tenant's owner does not find it.
    expect((await fileStart(attempt, carol)).source.manifestDigest).toBe(
      source.source.manifestDigest,
    );
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/agent-runs/${attempt}/file-start`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    // The preview of such a start is ready.
    const preview = RunPreview.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/tasks/${task}/run-preview?agentId=${ids.hosted}&fromRunId=${attempt}`,
        h,
      ),
    );
    expect(preview.ready).toBe(true);
    expect(preview.reasons.map((r) => r.code)).not.toContain('file_start_refused');
  });

  it('refuses before dispatch: wrong role, another task, another tenant, a stale manifest', async () => {
    const pin = startFrom(source);
    await carol
      .post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted, startFrom: pin }, h)
      .expect(403);
    const other = await readyTask(r1.id, 'Another task');
    const foreign = await rustAlice
      .post(`/v1/tasks/${other}/runs`, { agentId: ids.hosted, startFrom: pin }, h)
      .expect(404);
    expect(foreign.body.code).toBe('not_found');
    const otherPreview = RunPreview.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/tasks/${other}/run-preview?agentId=${ids.hosted}&fromRunId=${attempt}`,
        h,
      ),
    );
    expect(otherPreview.ready).toBe(false);
    expect(otherPreview.reasons.find((r) => r.code === 'file_start_refused')?.blocking).toBe(true);
    // Bob is no member of Alice's tenant: nothing there exists for him.
    await bob
      .post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted, startFrom: pin }, h)
      .expect(404);
    const stale = await rustAlice
      .post(
        `/v1/tasks/${task}/runs`,
        { agentId: ids.hosted, startFrom: { ...pin, manifestDigest: `sha256:${'0'.repeat(64)}` } },
        h,
      )
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    await rustAlice
      .post(
        `/v1/tasks/${task}/runs`,
        { agentId: ids.hosted, startFrom: { ...pin, terminalSeq: pin.terminalSeq + 1 } },
        h,
      )
      .expect(412);
    expect(await runsOf(task)).toBe(1);
    expect(await runsOf(other)).toBe(0);
  });

  it('two concurrent starts from the same attempt make one run', async () => {
    const pin = startFrom(source);
    let sawNotice = false;
    let firstUser = '';
    script = (step, messages) => {
      if (step === 0) {
        const user = messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content)
          .join('\n');
        firstUser = user;
        sawNotice =
          user.includes('Starting point') &&
          user.includes('src/value.mjs') &&
          user.includes(base.slice(0, 12));
        return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
      }
      if (step === 1) {
        const read = [...messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
        // The working copy holds the attempt's final bytes, not the draft or the base.
        if (!read.includes("'final'")) return { content: `wrong content: ${read.slice(0, 200)}` };
        return { toolCalls: [call('workspace_write', { path: 'src/extra.mjs', content: EXTRA })] };
      }
      return { content: 'Kept the attempt’s files and added extra.' };
    };
    const [a, b] = await Promise.all([
      rustAlice.post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted, startFrom: pin }, h),
      rustAlice.post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted, startFrom: pin }, h),
    ]);
    expect([a.status, b.status].sort()).toEqual([202, 409]);
    fresh = (a.status === 202 ? a : b).body.id as string;
    expect(fresh).not.toBe(attempt);
    expect(await runsOf(task)).toBe(2);
    const done = await finished(fresh);
    expect(done.outcome).toBe('completed_unverified');
    expect(sawNotice, firstUser.slice(-1500)).toBe(true);
  }, 300_000);

  it('the fresh run starts at the original base with the exact files, tests and publishes them', async () => {
    const ev = await eventsOf(fresh);
    const prepared = ev.find((e) => e.type === 'WORKSPACE_PREPARED')!.payload;
    expect(prepared.baseSha).toBe(base);
    expect(prepared.startsFrom).toMatchObject({ runId: attempt, baseSha: base, files: 2 });
    expect(ev.find((e) => e.type === 'RUN_QUEUED')!.payload.startsFrom).toMatchObject({
      runId: attempt,
      manifestDigest: source.source.manifestDigest,
    });
    // Its own fresh test evidence, from a clean copy of base + inherited + its own edit.
    const report = ev.find(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    )!;
    expect((report.payload.report as { outcome: string }).outcome).toBe('passed');
    const [log] = await q<{ run_id: string }>('SELECT run_id FROM artifacts WHERE id = $1', [
      report.payload.artifactId,
    ]);
    expect(log!.run_id).toBe(fresh);
    // Published on the original base: exact bytes of both inherited files and the new one.
    const commit = r1.s.commits.at(-1)!;
    expect(commit.baseSha).toBe(base);
    const blob = (path: string) =>
      execFileSync('git', ['-C', r1.s.dir, 'show', `${commit.sha}:${path}`]).toString('utf8');
    expect(blob('src/value.mjs')).toBe(FINAL);
    expect(blob('docs/notes.md')).toBe(NOTES);
    expect(blob('src/extra.mjs')).toBe(EXTRA);
    expect(blob('README.md')).toBe('fixture\n');
    expect(r1.s.isAncestor(moved, commit.sha)).toBe(false);
    // The inherited files are the fresh run's own artifacts, pinned to the attempt's writes.
    const inherited = await q<{ path: string; sha256: string; run_id: string; source_seq: number }>(
      `SELECT f.path, f.sha256, a.run_id, f.source_seq FROM run_file_start_files f
         JOIN artifacts a ON a.id = f.artifact_id WHERE f.run_id = $1 ORDER BY f.ordinal`,
      [fresh],
    );
    expect(inherited.map((f) => [f.path, f.sha256, f.run_id])).toEqual([
      ['src/value.mjs', sha(FINAL), fresh],
      ['docs/notes.md', sha(NOTES), fresh],
    ]);
  });

  it('the reviewer sees what was inherited and what the run changed after', async () => {
    const s = await fileStart(fresh);
    expect(s.startedFrom).toMatchObject({ sourceRunId: attempt, baseSha: base });
    expect(s.startedFrom!.files.map((f) => [f.path, f.editedAfter])).toEqual([
      ['src/value.mjs', 0],
      ['docs/notes.md', 0],
    ]);
    // It published, so it is not a source itself.
    expect(s.source.refusal?.code).toBe('pull_request');
    // Files written labels the run's own write published (the revision includes inherited files).
    const files = RunFilesWritten.parse(
      (await alice.get(`/v1/agent-runs/${fresh}/files`, h).expect(200)).body,
    );
    const extra = files.files.find((f) => f.path === 'src/extra.mjs')!;
    expect(extra.latest.published).not.toBeNull();
    expect(extra.latest.tested?.outcome).toBe('passed');
  });
});

describe('refusals of an attempt that cannot be reproduced or is not unpublished', () => {
  let repo: { id: string; s: RepoStandIn };
  let other: { id: string; s: RepoStandIn };
  let task = '';
  let attempt: { runId: string; arts: string[] };
  const BASE = 'b'.repeat(40);

  const refusal = async (expected: string) => {
    const s = await fileStart(attempt.runId);
    expect(s.source.eligible).toBe(false);
    expect(s.source.refusal?.code).toBe(expected);
    const r = await rustAlice
      .post(
        `/v1/tasks/${task}/runs`,
        {
          agentId: ids.hosted,
          startFrom: {
            runId: attempt.runId,
            terminalSeq: s.source.terminal?.seq ?? 0,
            manifestDigest: s.source.manifestDigest ?? `sha256:${'0'.repeat(64)}`,
          },
        },
        h,
      )
      .expect(409);
    expect(r.body.code).toBe('file_start_unavailable');
    expect(r.body.detail).toBe(s.source.refusal?.message);
    // Nothing was started or dispatched.
    expect(await runsOf(task)).toBe(1);
    expect(
      (
        await q<{ n: number }>('SELECT count(*)::int AS n FROM run_dispatches WHERE task_id = $1', [
          task,
        ])
      )[0]!.n,
    ).toBe(0);
  };

  beforeAll(async () => {
    repo = await repository('refusals');
    other = await repository('elsewhere');
    task = await readyTask(repo.id, 'Refusals');
    attempt = await storedAttempt(task, ids.hosted, BASE, [
      ['src/a.mjs', 'export const a = 1;\n'],
      ['src/a.mjs', 'export const a = 2;\n'],
      ['src/b.mjs', 'export const b = 1;\n'],
    ]);
    expect((await fileStart(attempt.runId)).source.eligible).toBe(true);
  });

  it('an unresolved publication', async () => {
    await untriggered(
      'run_effect_authorizations',
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name) VALUES ($1,$2,$3,99,'publication','publish')`,
      [tenant, p.company, attempt.runId],
    );
    await refusal('publication_unresolved');
    await untriggered(
      'run_effect_authorizations',
      'DELETE FROM run_effect_authorizations WHERE run_id = $1',
      [attempt.runId],
    );
  });

  it('a changed task repository', async () => {
    await untriggered('tasks', 'UPDATE tasks SET repository_id = $2 WHERE id = $1', [
      task,
      other.id,
    ]);
    await refusal('repository_changed');
    await untriggered('tasks', 'UPDATE tasks SET repository_id = $2 WHERE id = $1', [
      task,
      repo.id,
    ]);
  });

  it('a final file whose stored content does not match its digest', async () => {
    // Same length, other bytes: only the digest tells them apart.
    await untriggered('artifacts', `UPDATE artifacts SET bytes = $2 WHERE id = $1`, [
      attempt.arts[1],
      Buffer.from('export const a = 3;\n', 'utf8'),
    ]);
    await refusal('digest_mismatch');
    await untriggered('artifacts', `UPDATE artifacts SET bytes = $2 WHERE id = $1`, [
      attempt.arts[1],
      Buffer.from('export const a = 2;\n', 'utf8'),
    ]);
    expect((await fileStart(attempt.runId)).source.eligible).toBe(true);
  });

  it('a final file whose artifact is missing', async () => {
    await untriggered(
      'run_events',
      `UPDATE run_events SET payload = jsonb_set(payload, '{artifactId}', to_jsonb($2::text)) WHERE run_id = $1 AND payload->>'path' = 'src/b.mjs'`,
      [attempt.runId, randomUUID()],
    );
    await refusal('artifact_missing');
  });

  it('an attempt that opened a pull request', async () => {
    const t = await readyTask(repo.id, 'Published');
    const a = await storedAttempt(t, ids.hosted, BASE, [['src/c.mjs', 'c\n']]);
    await q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,50,'PR_OPENED','{}')`,
      [tenant, p.company, a.runId],
    );
    expect((await fileStart(a.runId)).source.refusal?.code).toBe('pull_request');
  });

  it('files too large for the employee’s private pool, while the platform worker may start', async () => {
    const t = await readyTask(repo.id, 'Large');
    const big = await storedAttempt(t, ids.hosted, BASE, [['data/big.txt', 'x'.repeat(1_000_000)]]);
    const s = await fileStart(big.runId);
    expect(s.source.eligible).toBe(true);
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
      .set('Authorization', `Bearer ${ids.poolToken}`)
      .expect(200);
    const pooled = RunPreview.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/tasks/${t}/run-preview?agentId=${ids.pooled}&fromRunId=${big.runId}`,
        h,
      ),
    );
    expect(pooled.reasons.find((r) => r.code === 'file_start_refused')?.message).toMatch(
      /private worker job/,
    );
    const r = await rustAlice
      .post(`/v1/tasks/${t}/runs`, { agentId: ids.pooled, startFrom: startFrom(s) }, h)
      .expect(409);
    expect(r.body.code).toBe('file_start_unavailable');
    expect(r.body.detail).toMatch(/private worker job/);
    const hosted = RunPreview.parse(
      await compareApiRead(
        client(native.publicUrl, 'alice@alpha.test'),
        alice,
        `/v1/tasks/${t}/run-preview?agentId=${ids.hosted}&fromRunId=${big.runId}`,
        h,
      ),
    );
    expect(hosted.reasons.map((x) => x.code)).not.toContain('file_start_refused');
    expect(await runsOf(t)).toBe(1);
  });
});

describe('on a private pool', () => {
  it('prepares the attempt’s base with its files, tests them in a clean copy and publishes', async () => {
    const repo = await repository('pooled');
    const head = execFileSync('git', ['-C', repo.s.dir, 'rev-parse', 'HEAD']).toString().trim();
    const task = await readyTask(repo.id, 'Pooled');
    const a = await storedAttempt(task, ids.pooled, head, [
      ['src/value.mjs', DRAFT],
      ['src/value.mjs', FINAL],
      ['docs/notes.md', NOTES],
    ]);
    const moved = repo.s.root.commit('acme', 'pooled', { 'README.md': 'moved on\n' });
    const s = await fileStart(a.runId);
    expect(s.source.eligible).toBe(true);
    let read = '';
    script = (step, messages) => {
      if (step === 0) return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
      read = [...messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
      return { content: 'Kept the attempt’s files.' };
    };
    const started = await rustAlice
      .post(`/v1/tasks/${task}/runs`, { agentId: ids.pooled, startFrom: startFrom(s) }, h)
      .expect(202);
    const done = await finished(started.body.id as string);
    expect(done.outcome, done.failureReason ?? '').toBe('completed_unverified');
    expect(read).toContain("'final'");
    const ev = await eventsOf(done.id);
    const prepared = ev.find((e) => e.type === 'WORKSPACE_PREPARED')!.payload;
    expect(prepared.baseSha).toBe(head);
    expect(prepared.workerPool).toBe(true);
    expect(prepared.startsFrom).toMatchObject({ runId: a.runId, files: 2 });
    const report = ev.find(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    )!;
    expect((report.payload.report as { outcome: string }).outcome).toBe('passed');
    const commit = repo.s.commits.at(-1)!;
    expect(commit.baseSha).toBe(head);
    expect(repo.s.isAncestor(moved, commit.sha)).toBe(false);
    const blob = (path: string) =>
      execFileSync('git', ['-C', repo.s.dir, 'show', `${commit.sha}:${path}`]).toString('utf8');
    expect(blob('src/value.mjs')).toBe(FINAL);
    expect(blob('docs/notes.md')).toBe(NOTES);
  }, 300_000);
});
