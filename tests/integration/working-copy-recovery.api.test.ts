import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, TaskEvidence, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities, PoolJobError } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { firstIssue, PoolWorkspaceToolInput } from '../../apps/worker/src/pool-contract.js';
import { beginWrite } from '../../apps/worker/src/working-copy.js';
import { workspaceDir, writeText } from '../../apps/worker/src/workspace.js';
import type { AddressInfo } from 'node:net';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';

/**
 * ADR-0127 on both execution paths (the platform worker and in-process private pools over the
 * HTTPS job protocol), with real PostgreSQL, Keycloak tokens, Temporal, REAL git fixtures and the
 * REAL Docker sandbox:
 *
 * 1. The working copy is reproduced from durable records whenever its state is uncertain: an
 *    interrupted extraction, a write that reached disk but never committed. Final verification
 *    runs in a clean copy, so an unrecorded overwrite or an extra file that would change the
 *    result never reaches the tested tree, the published tree or the evidence. The last of two
 *    writes to a path wins; a missing or corrupt artifact stops publication before anything.
 * 2. A repository with more than 500 files is listed completely, page by page, with a cursor
 *    bound to run, directory and committed state; an older pool can neither be sent the request
 *    nor have its unpaged answer shown as complete.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `working-copy-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
/** The scripted model: `hook` runs first (it may change the worker host's disk), then `script`. */
let hook: (step: number, messages: ChatMessage[]) => Promise<void> = async () => undefined;
let script: (step: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
class HookedModel extends ScriptedModel {
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    await hook(req.messages.filter((m) => m.role === 'assistant').length, req.messages);
    return super.chat(req);
  }
}
const modelFor = () =>
  new HookedModel((_s, messages) =>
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

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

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
const FINAL = "export const v = 'final';\n";

async function repository(name: string, files: Record<string, string>) {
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
  const s = repoStandIn('acme', name, files);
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

let currentTask = '';
async function codingTask(repositoryId: string, title: string) {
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

async function run(taskId: string, agentId: string) {
  currentTask = taskId;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      240_000,
    ),
  );
}
/** The working copy directory of the run in progress (same host for the platform and pools). */
async function liveDir(): Promise<string> {
  const [r] = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [
    currentTask,
  ]);
  return workspaceDir(r!.id);
}
/** The content of the last tool result the model saw, parsed from its untrusted-data wrapper. */
function lastTool(messages: ChatMessage[]): Record<string, unknown> {
  const m = [...messages].reverse().find((x) => x.role === 'tool')!;
  const json = m.content.split('\n')[1]!;
  return JSON.parse(json) as Record<string, unknown>;
}

/** A pool over the HTTPS job protocol, optionally with its workspace tool replaced. */
async function pool(
  name: string,
  wrap?: (real: (raw: unknown) => Promise<unknown>) => (raw: unknown) => Promise<unknown>,
): Promise<string> {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  const acts = createPoolActivities({
    tenantId: tenant,
    modelFor: () => modelFor(),
    log: pino({ level: 'silent' }),
    repoFor,
    testRunners: ['node_test'],
  });
  const activities = wrap
    ? { ...acts, poolWorkspaceTool: wrap(acts.poolWorkspaceTool) as typeof acts.poolWorkspaceTool }
    : acts;
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: issued.token!,
    version: 'test-pool/1',
    activities,
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = client.run();
  stops.push(async () => {
    client.stop();
    await running;
  });
  return issued.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'working-copy-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: [
          'task_details',
          'workspace_read',
          'workspace_write',
          'workspace_list',
          'run_tests',
        ],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 14,
        maxToolCalls: 12,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}WC_GH_TOKEN`;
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
  ids.pooled = await agent('pool-engineer', await pool('Pool'));
  // A pool released before ADR-0127: its strict input refuses the committed state.
  ids.olderInput = await agent(
    'older-input',
    await pool('Older pool', () => async (raw) => {
      const r = PoolWorkspaceToolInput.omit({ workspaceState: true }).strict().safeParse(raw);
      if (!r.success)
        throw new PoolJobError(
          'PoolInputInvalid',
          `invalid pool job input: ${firstIssue(r.error)}`,
        );
      throw new Error('unreachable');
    }),
  );
  // A pool that answers a listing in the older shape (no completeness, no continuation).
  ids.olderAnswer = await agent(
    'older-answer',
    await pool('Unpaged pool', (real) => async (raw) => {
      const r = (await real(raw)) as { status: string; files?: string[] };
      return r.status === 'listed' ? { status: 'listed', files: r.files } : r;
    }),
  );
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

/** Publication facts of a run: reports, PR rows, opened events, published branches. */
async function outcome(runId: string, s: RepoStandIn) {
  const ev = await eventsOf(runId);
  return {
    ev,
    reports: ev
      .filter(
        (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
      )
      .map((e) => e.payload as Record<string, unknown> & { report: Record<string, unknown> }),
    opened: ev.filter((e) => e.type === 'PR_OPENED').map((e) => e.payload),
    prs: await q('SELECT id FROM pull_requests WHERE run_id = $1', [runId]),
    branches: git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/aicos/')
      .split('\n')
      .filter(Boolean),
  };
}

describe.skipIf(!dockerUp)('the working copy is reproduced from durable records (ADR-0127)', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: interrupted extraction, an uncommitted write, drift and an extra failing file never reach the tested or published tree; the last of two writes wins`, async () => {
      const { id, s } = await repository(`recover-${mode}`, BASE_FILES);
      const seen: Record<string, unknown>[] = [];
      hook = async (step) => {
        const dir = await liveDir();
        if (step === 0) {
          // A crash during extraction: a partial directory, no state record.
          await unlink(`${dir}.state.json`);
          await rm(path.join(dir, 'test'), { recursive: true, force: true });
        }
        if (step === 3) {
          // A write that reached disk, after which the transaction never committed.
          await beginWrite(dir, 'src/value.mjs', "export const v = 'unrecorded';\n");
          await writeText(dir, 'src/value.mjs', "export const v = 'unrecorded';\n");
          await writeText(
            dir,
            'test/extra.test.mjs',
            "import test from 'node:test';\ntest('x', () => { throw new Error('extra'); });\n",
          );
        }
        if (step === 5) {
          // Drift the state record does not know about: an overwrite and an extra failing test.
          await writeFile(path.join(dir, 'src/value.mjs'), "export const v = 'drift';\n");
          await mkdir(path.join(dir, 'test'), { recursive: true });
          await writeFile(
            path.join(dir, 'test/extra.test.mjs'),
            "import test from 'node:test';\ntest('x', () => { throw new Error('extra'); });\n",
          );
        }
      };
      script = (step, messages) => {
        if (step > 0) seen.push(lastTool(messages));
        switch (step) {
          case 0:
            return { toolCalls: [call('workspace_read', { path: 'test/value.test.mjs' })] };
          case 1:
            return {
              toolCalls: [
                // ADR-0159: a whole-file replacement names the revision it replaces.
                call('workspace_write', {
                  path: 'src/value.mjs',
                  content: "export const v = 'first';\n",
                  revision: fileRevision("export const v = 'base';\n"),
                }),
              ],
            };
          case 2:
            return {
              toolCalls: [
                call('workspace_write', {
                  path: './src/value.mjs',
                  content: FINAL,
                  revision: fileRevision("export const v = 'first';\n"),
                }),
              ],
            };
          case 3:
            return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
          case 4:
            return { toolCalls: [call('workspace_list', { path: 'test' })] };
          default:
            return { content: 'Done.' };
        }
      };
      const r = await run(await codingTask(id, `Recover ${mode}`), ids[mode]!);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      // The partial extraction was rebuilt before the first tool ran.
      expect(seen[0]).toMatchObject({ path: 'test/value.test.mjs', content: VALUE_TEST });
      // The uncommitted write was discarded: the copy holds the committed content again.
      // Two legitimate writes to one path, both recorded.
      expect(seen[1]).toMatchObject({ written: 'src/value.mjs' });
      expect(seen[2]).toMatchObject({ written: 'src/value.mjs' });
      expect(seen[3]).toMatchObject({ path: 'src/value.mjs', content: FINAL });
      expect(seen[4]).toMatchObject({
        path: 'test',
        files: ['test/value.test.mjs'],
        complete: true,
      });
      const o = await outcome(r.id, s);
      // Tested in a clean copy: the drifted value and the extra failing test were not there.
      expect(o.reports).toHaveLength(1);
      expect(o.reports[0]).toMatchObject({
        report: { outcome: 'passed', tests: 1, failed: 0 },
        ...(mode === 'hosted' ? { verifiedIn: 'clean_copy' } : {}),
      });
      // Published: exactly the base plus the last committed write.
      expect(o.prs).toHaveLength(1);
      expect(s.pulls).toHaveLength(1);
      const head = s.pulls[0]!.headSha;
      expect(s.show(head, 'src/value.mjs')).toBe(FINAL.trim());
      expect(git(s.dir, 'ls-tree', '-r', '--name-only', head).split('\n').sort()).toEqual([
        'README.md',
        'src/value.mjs',
        'test/value.test.mjs',
      ]);
      expect(o.opened[0]).toMatchObject({
        testsPassed: true,
        draft: false,
        revision: o.reports[0]!.revision,
        treeSha: git(s.dir, 'rev-parse', `${head}^{tree}`),
      });
      const evidence = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${currentTask}/evidence`, h).expect(200)).body,
      ).evidence;
      expect(evidence.find((e) => e.evidenceType === 'pull_request')?.summary).toMatchObject({
        files: ['src/value.mjs'],
        revision: o.reports[0]!.revision,
      });
      expect(evidence.find((e) => e.evidenceType === 'provider_test')?.summary).toMatchObject({
        outcome: 'passed',
        revision: o.reports[0]!.revision,
      });
      // No verification copies are left behind.
      const parent = path.dirname(workspaceDir(r.id));
      expect(existsSync(`${workspaceDir(r.id)}.state.json`)).toBe(true);
      expect(
        readdirSync(parent).filter(
          (n) => n.startsWith(`${r.id}.verify-`) || n.startsWith(`${r.id}.build-`),
        ),
      ).toEqual([]);
    }, 300_000);
  }

  for (const [mode, damage] of [
    ['hosted', 'missing'],
    ['pooled', 'corrupt'],
  ] as const) {
    it(`${mode}: a ${damage} write artifact stops publication before a branch, pull request or report`, async () => {
      const { id, s } = await repository(`damaged-${mode}`, BASE_FILES);
      hook = async (step) => {
        if (step !== 1) return;
        const [w] = await q<{ id: string }>(
          `SELECT (e.payload->>'artifactId') AS id FROM run_events e JOIN agent_runs r ON r.id = e.run_id
           WHERE r.task_id = $1 AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'workspace_write'`,
          [currentTask],
        );
        await q('ALTER TABLE artifacts DISABLE TRIGGER artifacts_immutable');
        try {
          if (damage === 'missing') await q('DELETE FROM artifacts WHERE id = $1', [w!.id]);
          else
            await q(`UPDATE artifacts SET bytes = convert_to(repeat('x', size_bytes), 'UTF8') WHERE id = $1`, [
              w!.id,
            ]);
        } finally {
          await q('ALTER TABLE artifacts ENABLE TRIGGER artifacts_immutable');
        }
      };
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/value.mjs',
                  content: FINAL,
                  revision: fileRevision("export const v = 'base';\n"),
                }),
              ],
            }
          : { content: 'Done.' };
      const r = await run(await codingTask(id, `Damaged ${mode}`), ids[mode]!);
      expect(r.state).toBe('failed');
      expect(r.failureReason).toMatch(
        damage === 'missing'
          ? /content of the write to src\/value\.mjs is missing/
          : /stored content of the write to src\/value\.mjs does not match its digest/,
      );
      expect(r.failureReason).toContain('nothing was tested or published');
      const o = await outcome(r.id, s);
      expect(o.reports).toEqual([]);
      expect(o.opened).toEqual([]);
      expect(o.prs).toEqual([]);
      expect(o.branches).toEqual([]);
      expect(s.pulls).toEqual([]);
      const evidence = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${currentTask}/evidence`, h).expect(200)).body,
      ).evidence;
      expect(
        evidence.filter((e) => ['pull_request', 'provider_test'].includes(e.evidenceType)),
      ).toEqual([]);
    }, 240_000);
  }
});

describe('a large repository is listed completely (ADR-0127)', () => {
  const big: Record<string, string> = {};
  for (let i = 0; i < 1100; i++)
    big[`packages/p${i % 3}/src/m${String(i % 11)}/file-${String(i).padStart(4, '0')}.mjs`] =
      `// ${i}\n`;
  // The entry point the agent is looking for sorts last: it is on the final page.
  big['zz-tools/entry/find-me.test.mjs'] = '// needed\n';
  big['node_modules/dep/index.js'] = '// excluded\n';
  const eligible = Object.keys(big)
    .filter((k) => !k.startsWith('node_modules/'))
    .sort();

  /** Pages through workspace_list with the returned cursor until complete. */
  const pager =
    (pages: Record<string, unknown>[]) =>
    (step: number, messages: ChatMessage[]): Step => {
      if (step === 0) return { toolCalls: [call('workspace_list', {})] };
      const page = lastTool(messages);
      pages.push(page);
      if (page.complete === false)
        return { toolCalls: [call('workspace_list', { cursor: page.nextCursor })] };
      return { content: 'Listed.' };
    };

  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: every eligible path exactly once over three pages, the needed file on the last; a cursor after a write or from another run is refused`, async () => {
      const { id } = await repository(`big-${mode}`, big);
      hook = async () => undefined;
      const pages: Record<string, unknown>[] = [];
      script = pager(pages);
      const r = await run(await codingTask(id, `List ${mode}`), ids[mode]!);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(pages).toHaveLength(3);
      const all = pages.flatMap((x) => x.files as string[]);
      expect(all).toEqual(eligible);
      expect(new Set(all).size).toBe(eligible.length);
      expect((pages[2]!.files as string[]).at(-1)).toBe('zz-tools/entry/find-me.test.mjs');
      expect(pages.map((x) => [x.total, (x.files as string[]).length, x.complete])).toEqual([
        [1101, 500, false],
        [1101, 500, false],
        [1101, 101, true],
      ]);
      // Each page is one tool call within the run's budget.
      expect(r.usage.toolCalls).toBe(3);
      const stale = pages[0]!.nextCursor as string;

      // A write between pages invalidates the cursor (a fresh listing is required).
      const errors: Record<string, unknown>[] = [];
      script = (step, messages) => {
        if (step === 0) return { toolCalls: [call('workspace_list', {})] };
        if (step === 1) {
          errors.push(lastTool(messages));
          return { toolCalls: [call('workspace_write', { path: 'NOTES.md', content: 'n\n' })] };
        }
        if (step === 2)
          return { toolCalls: [call('workspace_list', { cursor: errors[0]!.nextCursor })] };
        if (step === 3) {
          errors.push(lastTool(messages));
          // A cursor from another run.
          return { toolCalls: [call('workspace_list', { cursor: stale })] };
        }
        errors.push(lastTool(messages));
        return { content: 'Done.' };
      };
      const r2 = await run(await codingTask(id, `List changed ${mode}`), ids[mode]!);
      expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
      expect(errors[1]!.message).toMatch(
        /working copy changed since this listing began \(a file was written\); call workspace_list again without a cursor/,
      );
      expect(errors[2]!.message).toMatch(/the cursor belongs to another run/);
      const failed = (await eventsOf(r2.id)).filter(
        (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_list',
      );
      expect(failed).toHaveLength(2);
    }, 300_000);
  }

  it('an older pool is never sent the paged request, and an unpaged answer is never shown as complete', async () => {
    const { id } = await repository('big-older', big);
    hook = async () => undefined;
    script = pager([]);
    const r = await run(await codingTask(id, 'Older input'), ids.olderInput!);
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(/pool_worker_outdated: .*list a large repository completely/);
    expect(r.failureReason).toContain('aicos-private-worker/0.4.0 or later');

    const r2 = await run(await codingTask(id, 'Older answer'), ids.olderAnswer!);
    expect(r2.state).toBe('failed');
    expect(r2.failureReason).toMatch(/no completeness or continuation/);
    const ev = await eventsOf(r2.id);
    expect(
      ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_list'),
    ).toEqual([]);
  }, 300_000);
});
