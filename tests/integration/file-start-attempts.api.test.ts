import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  FileStartAttempts,
  InvitationCreated,
  RunFileStart,
} from '@aicos/contracts';
import type { ChatMessage } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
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
 * ADR-0166: "Choose an earlier attempt" for "Start from these files" (ADR-0161). With real
 * PostgreSQL, Keycloak tokens, Temporal, the platform worker and a git repository behind a
 * GitHub stand-in:
 *
 * - The task's attempts are listed newest first, a bounded page at a time, each resolved by the
 *   start's own resolver: base commit, final changed-file count, last test, or the refusal.
 * - Attempt A wrote useful files; a later attempt B failed before writing. A is eligible on page
 *   two; started from A, the fresh run's working copy holds A's bytes at A's base (not the moved
 *   branch head) and B is never substituted.
 * - Refused before anything is dispatched: a corrupt artifact, an unresolved publication, an
 *   attempt of another task (404), another tenant (404), a role that cannot start runs (403).
 * - Two tabs starting from different attempts at once: one run.
 */
let db: TestDatabase;
let api: RustTestApi;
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
let hosted = '';
let userId = '';
const taskQueue = `file-start-attempts-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();
const sha = (b: string | Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

let script: (
  step: number,
  messages: ChatMessage[],
) => { content?: string; toolCalls?: unknown[] } = () => ({ content: 'nothing' });
const modelFor = () =>
  new ScriptedModel(
    (_s, messages) =>
      script(messages.filter((m) => m.role === 'assistant').length, messages) as ReturnType<
        ConstructorParameters<typeof ScriptedModel>[0]
      >,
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
            const fn = svc[prop as string];
            if (!fn) throw new Error(`no fixture method ${String(prop)}`);
            return fn(owner, name, ...rest);
          },
  });

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const runsOf = async (taskId: string) =>
  (
    await q<{ n: number }>('SELECT count(*)::int AS n FROM agent_runs WHERE task_id = $1', [taskId])
  )[0]?.n;
const dispatchesOf = async (taskId: string) =>
  (
    await q<{ n: number }>('SELECT count(*)::int AS n FROM run_dispatches WHERE task_id = $1', [
      taskId,
    ])
  )[0]?.n;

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

/**
 * A terminal attempt arranged as stored (superuser), created `minutesAgo`: prepared at `base`
 * (none: it failed before preparing a working copy), then `writes` in order.
 */
async function storedAttempt(
  taskId: string,
  minutesAgo: number,
  base: string | null,
  writes: [string, string][],
) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{workspace_read,workspace_write}',
            $5, 'failed', 'budget_exhausted', now() - make_interval(mins => $6), now() - make_interval(mins => $6),
            now() - make_interval(mins => $6) + interval '30 seconds'
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, hosted, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, userId, minutesAgo],
  );
  const runId = r?.id ?? '';
  const ev = (seq: number, type: string, payload: unknown) =>
    q(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
      [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
    );
  await ev(0, 'RUN_QUEUED', {});
  if (base) await ev(2, 'WORKSPACE_PREPARED', { baseSha: base, defaultBranch: 'main', files: 3 });
  let seq = 3;
  const arts: string[] = [];
  for (const [path, content] of writes) {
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
    seq += 3;
  }
  await ev(seq, base ? 'BUDGET_EXHAUSTED' : 'RUN_FAILED', { reason: 'stopped' });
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

const list = async (taskId: string, query = '', c: ApiClient = alice) =>
  FileStartAttempts.parse(
    await compareApiRead(
      client(native.publicUrl, c === alice ? 'alice@alpha.test' : 'carol@alpha.test'),
      c,
      `/v1/tasks/${taskId}/file-start-attempts${query}`,
      h,
    ),
  );
const fileStart = async (runId: string) =>
  RunFileStart.parse(
    await compareApiRead(
      client(native.publicUrl, 'alice@alpha.test'),
      alice,
      `/v1/agent-runs/${runId}/file-start`,
      h,
    ),
  );
const pinOf = (s: ReturnType<typeof RunFileStart.parse>) => ({
  runId: s.runId,
  terminalSeq: s.source.terminal?.seq ?? -1,
  manifestDigest: s.source.manifestDigest ?? '',
});
const finished = (runId: string) =>
  waitForRun(
    alice,
    tenant,
    runId,
    (r) => r.state !== 'queued' && r.state !== 'running',
    240_000,
  ).then((r) => AgentRun.parse(r));

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'file-start-attempts');
  bobTenant = await createTenant(bob, 'file-start-attempts-other');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  userId = (await alice.get('/v1/me').expect(200)).body.id as string;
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
  const ref = `env:${tenantSecretPrefix(tenant)}FSA_GH_TOKEN`;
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
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('choose an earlier attempt (ADR-0166)', () => {
  let repo: { id: string; s: RepoStandIn };
  let task = '';
  let base = '';
  let moved = '';
  let a: { runId: string; arts: string[] }; // useful files, oldest
  let corrupt: { runId: string; arts: string[] };
  let unresolved: { runId: string; arts: string[] };
  let b: { runId: string; arts: string[] }; // failed before writing, latest

  beforeAll(async () => {
    repo = await repository('attempts');
    base = execFileSync('git', ['-C', repo.s.dir, 'rev-parse', 'HEAD']).toString().trim();
    task = await readyTask(repo.id, 'Round to cents');
    a = await storedAttempt(task, 40, base, [
      ['src/value.mjs', DRAFT],
      ['src/value.mjs', FINAL],
      ['docs/notes.md', NOTES],
    ]);
    corrupt = await storedAttempt(task, 30, base, [['src/value.mjs', "export const v = 'c';\n"]]);
    unresolved = await storedAttempt(task, 20, base, [['src/u.mjs', 'u\n']]);
    b = await storedAttempt(task, 10, null, []);
    // A's stored bytes changed after the fact (same length): only the digest tells.
    await untriggered('artifacts', 'UPDATE artifacts SET bytes = $2 WHERE id = $1', [
      corrupt.arts[0],
      Buffer.from("export const v = 'x';\n", 'utf8'),
    ]);
    await untriggered(
      'run_effect_authorizations',
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name) VALUES ($1,$2,$3,99,'publication','publish')`,
      [tenant, p.company, unresolved.runId],
    );
    // The default branch moves on: a start from A must not start there.
    moved = repo.s.root.commit('acme', 'attempts', { 'README.md': 'moved on\n' });
  });

  it('pages the attempts newest first; A is eligible on page two; refusals say why', async () => {
    const one = await list(task, '?limit=2');
    expect(one.items.map((i) => i.runId)).toEqual([b.runId, unresolved.runId]);
    expect(one.items[0]).toMatchObject({
      latest: true,
      eligible: false,
      refusal: { code: 'no_workspace' },
      baseSha: null,
      fileCount: 0,
    });
    expect(one.items[1]).toMatchObject({
      latest: false,
      eligible: false,
      refusal: { code: 'publication_unresolved' },
    });
    expect(one.items[1]?.refusal?.message).toMatch(/what reached GitHub is unknown/);
    expect(one.next).not.toBeNull();
    const two = await list(task, `?limit=2&cursor=${encodeURIComponent(one.next ?? '')}`);
    expect(two.items.map((i) => i.runId)).toEqual([corrupt.runId, a.runId]);
    expect(two.items[0]).toMatchObject({ eligible: false, refusal: { code: 'digest_mismatch' } });
    expect(two.items[1]).toMatchObject({
      eligible: true,
      refusal: null,
      baseSha: base,
      fileCount: 2,
      totalBytes: Buffer.byteLength(FINAL) + Buffer.byteLength(NOTES),
      terminalType: 'BUDGET_EXHAUSTED',
      agentName: 'Hosted engineer',
    });
    expect(two.next).toBeNull();
    // The whole history in one page, and the auditor reads it too.
    const all = await list(task, '', carol);
    expect(all.items.map((i) => i.runId)).toEqual([
      b.runId,
      unresolved.runId,
      corrupt.runId,
      a.runId,
    ]);
    expect((await list(task, '?cursor=99999999999999999999.' + a.runId)).items).toEqual(all.items);
    // Bounded pages and opaque cursors.
    await alice.get(`/v1/tasks/${task}/file-start-attempts?limit=11`, h).expect(400);
    const bad = await client(native.publicUrl, 'alice@alpha.test')
      .get(`/v1/tasks/${task}/file-start-attempts?cursor=nope`, h)
      .expect(400);
    expect(bad.body.code).toBe('invalid_cursor');
    // Another tenant and an unknown task find nothing.
    await bob
      .get(`/v1/tasks/${task}/file-start-attempts`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    const nm = await bob.get(`/v1/tasks/${task}/file-start-attempts`, h);
    expect([403, 404]).toContain(nm.status);
    await alice.get(`/v1/tasks/${randomUUID()}/file-start-attempts`, h).expect(404);
  });

  it('refuses a corrupt artifact, an unresolved publication and another task’s attempt', async () => {
    for (const [src, code] of [
      [corrupt, 'digest_mismatch'],
      [unresolved, 'publication_unresolved'],
    ] as const) {
      const s = await fileStart(src.runId);
      expect(s.source.refusal?.code).toBe(code);
      const r = await rustAlice
        .post(
          `/v1/tasks/${task}/runs`,
          {
            agentId: hosted,
            startFrom: {
              runId: src.runId,
              terminalSeq: s.source.terminal?.seq ?? 0,
              manifestDigest: s.source.manifestDigest ?? `sha256:${'0'.repeat(64)}`,
            },
          },
          h,
        )
        .expect(409);
      expect(r.body.code).toBe('file_start_unavailable');
    }
    // An eligible attempt of another task, submitted to this one.
    const otherTask = await readyTask(repo.id, 'Another task');
    const foreign = await storedAttempt(otherTask, 5, base, [['src/o.mjs', 'o\n']]);
    const fs = await fileStart(foreign.runId);
    expect(fs.source.eligible).toBe(true);
    const r = await rustAlice
      .post(`/v1/tasks/${task}/runs`, { agentId: hosted, startFrom: pinOf(fs) }, h)
      .expect(404);
    expect(r.body.code).toBe('not_found');
    expect((await list(task)).items.map((i) => i.runId)).not.toContain(foreign.runId);
    // A role that cannot start runs.
    await carol
      .post(
        `/v1/tasks/${task}/runs`,
        { agentId: hosted, startFrom: pinOf(await fileStart(a.runId)) },
        h,
      )
      .expect(403);
    expect(await runsOf(task)).toBe(4);
    expect(await dispatchesOf(task)).toBe(0);
  });

  it('two tabs starting from different attempts at once make one run', async () => {
    const t2 = await readyTask(repo.id, 'Two tabs');
    const x = await storedAttempt(t2, 9, base, [['src/value.mjs', FINAL]]);
    const y = await storedAttempt(t2, 8, base, [['docs/notes.md', NOTES]]);
    const px = pinOf(await fileStart(x.runId));
    const py = pinOf(await fileStart(y.runId));
    script = () => ({ content: 'Kept the attempt’s files.' });
    const [rx, ry] = await Promise.all([
      rustAlice.post(`/v1/tasks/${t2}/runs`, { agentId: hosted, startFrom: px }, h),
      rustAlice.post(`/v1/tasks/${t2}/runs`, { agentId: hosted, startFrom: py }, h),
    ]);
    expect([rx.status, ry.status].sort()).toEqual([202, 409]);
    expect(await runsOf(t2)).toBe(3);
    const won = (rx.status === 202 ? rx : ry).body.id as string;
    const [pinned] = await q<{ source_run_id: string }>(
      'SELECT source_run_id FROM run_file_starts WHERE run_id = $1',
      [won],
    );
    expect(pinned?.source_run_id).toBe(rx.status === 202 ? x.runId : y.runId);
    await finished(won);
  }, 300_000);

  it('started from A (not the latest B): A’s bytes at A’s base', async () => {
    const s = await fileStart(a.runId);
    expect(s.source.eligible).toBe(true);
    const reads: Record<string, string> = {};
    script = (step, messages) => {
      const last = [...messages].reverse().find((m) => m.role === 'tool')?.content ?? '';
      if (step === 1) reads['src/value.mjs'] = last;
      if (step === 2) reads['docs/notes.md'] = last;
      if (step === 0) return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
      if (step === 1) return { toolCalls: [call('workspace_read', { path: 'docs/notes.md' })] };
      return { content: 'Kept the attempt’s files.' };
    };
    const started = AgentRun.parse(
      (
        await rustAlice
          .post(`/v1/tasks/${task}/runs`, { agentId: hosted, startFrom: pinOf(s) }, h)
          .expect(202)
      ).body,
    );
    const done = await finished(started.id);
    expect(done.outcome, done.failureReason ?? '').toBe('completed_unverified');
    expect(reads['src/value.mjs']).toContain("'final'");
    expect(reads['docs/notes.md']).toContain('keep cents');
    const [fs] = await q<{ source_run_id: string; base_sha: string }>(
      'SELECT source_run_id, base_sha FROM run_file_starts WHERE run_id = $1',
      [started.id],
    );
    expect(fs).toEqual({ source_run_id: a.runId, base_sha: base });
    const ev = await q<{ type: string; payload: Record<string, unknown> }>(
      'SELECT type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
      [started.id],
    );
    const prepared = ev.find((e) => e.type === 'WORKSPACE_PREPARED')?.payload;
    expect(prepared?.baseSha).toBe(base);
    expect(prepared?.startsFrom).toMatchObject({ runId: a.runId, files: 2 });
    // Published on A's base with A's exact bytes, not on the moved head.
    const commit = repo.s.commits.at(-1);
    expect(commit?.baseSha).toBe(base);
    expect(repo.s.isAncestor(moved, commit?.sha ?? '')).toBe(false);
    const blob = (path: string) =>
      execFileSync('git', ['-C', repo.s.dir, 'show', `${commit?.sha}:${path}`]).toString('utf8');
    expect(blob('src/value.mjs')).toBe(FINAL);
    expect(blob('docs/notes.md')).toBe(NOTES);
    // The fresh run is now the latest attempt; it published, so it is not a source.
    const now = await list(task, '?limit=1');
    expect(now.items[0]).toMatchObject({ runId: started.id, latest: true, eligible: false });
  }, 300_000);
});
