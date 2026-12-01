import {
  startNative,
  stopNative as stopNativeApi,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { githubRepositoryTransport } from '../support/github-transport.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { signedActivities } from '../support/signed-activities.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
import {
  BaselineCheck,
  BaselineCheckRecovery,
  BaselineCheckSelection,
  InvitationCreated,
  RepositoryTestProfile,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { signEnvelope } from '@aicos/agent-runtime';
import { createDb, withRunTx, type DB } from '@aicos/database';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { git } from '../support/git.js';

/**
 * ADR-0123: recovering a baseline check whose worker was lost, and freshness that is never
 * "current" without a successful head comparison. The native worker polls a separate queue.
 * The suite invokes its signed Rust baseline activity directly through Temporal, so a test can stop it after it claimed the
 * check (its download never returns: the worker is lost) and release it later (a late result).
 * Real PostgreSQL, Keycloak tokens, the real Docker sandbox and real git fixtures behind a
 * GitHub stand-in that can be made unreachable. Deadlines are moved into the past by the
 * superuser with triggers off (the only way to reach "past deadline" without waiting ten
 * minutes); every transition under test goes through the API or the worker role.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let transport: Awaited<ReturnType<typeof githubRepositoryTransport>>;
let db: TestDatabase;
let nativeApi: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let api: RustTestApi;
let wdb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection: string;
const ids: Record<string, string> = {};
const standIns = new Map<string, RepoStandIn>();
/** GitHub unreachable for the API's head reads (the worker downloads are separate). */
let githubDown = false;
/** Downloads of these repositories wait for the gate: the worker holding them is "lost". */
const held = new Map<string, Promise<void>>();

const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : async (owner: string, name: string, ...rest: unknown[]) => {
            if (prop === 'getRepository' && githubDown)
              throw new Error('connect ECONNREFUSED api.github.com');
            if (prop === 'downloadTarball') await held.get(`${owner}/${name}`);
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.su.query<T>(text, params)).rows;
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });

let direct: Awaited<ReturnType<typeof signedActivities>>;
let stopWorker: (() => Promise<void>) | undefined;
const runCheck = (signed: string) => direct.run('runBaselineCheck', signed);
const token = (checkId: string) =>
  signEnvelope(
    { runId: checkId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 7200 },
    TEST_ENVELOPE_KEY,
  );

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
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, files);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}

async function agent(slug: string, workerPoolId: string | null = null) {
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

const selection = async (taskId: string, agentId: string, c: ApiClient = nativeAlice) =>
  BaselineCheckSelection.parse(
    (await c.get(`/v1/tasks/${taskId}/baseline-check?agentId=${agentId}`, h).expect(200)).body,
  );
const request = async (taskId: string, agentId: string) =>
  BaselineCheck.parse(
    (await nativeAlice.post(`/v1/tasks/${taskId}/baseline-checks`, { agentId }, ifm(0)).expect(202))
      .body,
  );
const recover = (
  taskId: string,
  checkId: string,
  agentId: string,
  c = nativeAlice,
  headers = ifm(0),
) => c.post(`/v1/tasks/${taskId}/baseline-checks/${checkId}/recover`, { agentId }, headers);
const check = async (id: string) =>
  (
    await q<{ status: string; failure_reason: string | null; report: unknown }>(
      'SELECT status, failure_reason, report FROM repository_baseline_checks WHERE id = $1',
      [id],
    )
  )[0]!;
const checksOf = async (repositoryId: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM repository_baseline_checks WHERE repository_id = $1',
      [repositoryId],
    )
  )[0]!.n;
/** Moves the check's deadline into the past (triggers off: the guard keeps deadlines fixed). */
async function pastDeadline(checkId: string) {
  if (!/^[0-9a-f-]{36}$/.test(checkId)) throw new Error('not a check id');
  // One simple-protocol batch: the setting is local to its transaction.
  await db.su.query(
    `BEGIN; SET LOCAL session_replication_role = replica;
     UPDATE repository_baseline_checks SET deadline_at = now() - interval '1 second' WHERE id = '${checkId}';
     COMMIT;`,
  );
}
/** Waits until the worker activity claimed the check (queued → running). */
async function claimed(checkId: string) {
  const until = Date.now() + 20_000;
  while ((await check(checkId)).status !== 'running') {
    if (Date.now() > until) throw new Error(`check ${checkId} was not claimed`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
/** A late result: exactly the worker's conditional completion, as the check's own worker. */
const lateComplete = (checkId: string, done: { report: unknown; log: string; logSha: string }) =>
  withRunTx(
    wdb,
    { runId: checkId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
    (trx) =>
      trx
        .updateTable('repository_baseline_checks')
        .set({
          status: 'completed',
          report: JSON.stringify(done.report),
          log: done.log,
          log_sha256: done.logSha,
          finished_at: new Date(),
        })
        .where('id', '=', checkId)
        .where('status', '=', 'running')
        .executeTakeFirst(),
  ).then((r) => r.numUpdatedRows === 1n);

beforeAll(async () => {
  db = await createTestDatabase();
  // Observe each signed activity explicitly while leaving the API dispatch queue unpolled.
  const taskQueue = `baseline-recovery-${randomUUID()}`;
  transport = await githubRepositoryTransport(repoFor);
  api = await startRustApi(db, {
    taskQueue,
    env: transport.env,
  });
  wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'baseline-recovery');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'baseline-recovery-other') };
  const ref = `env:${tenantSecretPrefix(tenant)}RECOVERY_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  const activityBase = taskQueue + '-observed';
  stopWorker = await startNativeWorkflows(activityBase, undefined, undefined, {
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    envelopeKey: TEST_ENVELOPE_KEY,
    transportEnv: transport.env,
  });
  direct = await signedActivities(activityBase + '-planning-activities-v1');
  await api.restart();
  nativeApi = await startNative(db.runtimeUrl, {
    ...transport.env,
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
  });
  nativeAlice = client(nativeApi.publicUrl, 'alice@alpha.test');
  carol = client(nativeApi.publicUrl, 'carol@alpha.test');
  bob = client(nativeApi.publicUrl, 'bob@beta.test');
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
  ids.hosted = await agent('recovery-hosted');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'aicos-private-worker/0.4.0' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  ids.pooled = await agent('recovery-pooled', pool.id);
}, 180_000);

afterAll(async () => {
  await stopNativeApi(nativeApi?.child);
  await transport?.close();
  await api?.close();
  await stopWorker?.();
  await direct?.close();
  await wdb?.destroy();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

const PASSING = {
  'test/math.test.mjs':
    "import test from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1 + 1, 2));\n",
};
const FAILING = {
  'test/broken.test.mjs':
    "import test from 'node:test';\nimport assert from 'node:assert';\ntest('fails', () => assert.fail('broken on main'));\n",
};
/** A real completed check's result, reused as a late worker's answer in the races. */
let realResult: { report: unknown; log: string; logSha: string } | null = null;

describe.skipIf(!dockerUp)('freshness needs a successful head comparison (ADR-0123)', () => {
  it('GitHub unreachable after a passing check, restored at the same and at a different SHA', async () => {
    const { id, s } = await repository('fresh-pass', PASSING);
    const taskId = await readyTask(id, 'Fresh');
    const queued = await request(taskId, ids.hosted!);
    expect(await runCheck(token(queued.id))).toBe('completed');
    const ok = await selection(taskId, ids.hosted!);
    expect(ok).toMatchObject({ freshness: 'current', current: true, stale: [], overdue: false });
    expect(ok.latest).toMatchObject({ id: queued.id, status: 'completed' });
    expect(ok.latest!.report).toMatchObject({ outcome: 'passed' });
    realResult = {
      report: ok.latest!.report,
      log: ok.latest!.log!,
      logSha: ok.latest!.logSha256!,
    };

    // 1. GitHub unreachable: the result and its tested SHA stay, but it is not "current".
    githubDown = true;
    const down = await selection(taskId, ids.hosted!);
    expect(down).toMatchObject({
      headSha: null,
      freshness: 'unverified',
      current: false,
      stale: [],
    });
    expect(down.latest).toMatchObject({ id: queued.id, commitSha: queued.commitSha });
    expect(down.latest!.report).toMatchObject({ outcome: 'passed' });
    // Nothing can be queued against an unread head.
    const refused = await alice
      .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId: ids.hosted }, ifm(0))
      .expect(503);
    expect(refused.body.code).toBe('not_ready');

    // 2. Restored at the same SHA: current again.
    githubDown = false;
    expect(await selection(taskId, ids.hosted!)).toMatchObject({
      headSha: queued.commitSha,
      freshness: 'current',
      current: true,
    });

    // 3. Restored at a different SHA: stale, the branch moved.
    const moved = s.root.commit('acme', 'fresh-pass', { 'NOTES.md': 'moved\n' });
    const stale = await selection(taskId, ids.hosted!);
    expect(stale).toMatchObject({ headSha: moved, freshness: 'stale', current: false });
    expect(stale.stale).toEqual(['head_moved']);

    // The repository's GitHub connection removed: unavailable and unverified, the result still shown.
    await q(`UPDATE repositories SET connection_id = NULL WHERE id = $1`, [id]);
    try {
      const off = await selection(taskId, ids.hosted!);
      expect(off).toMatchObject({ headSha: null, freshness: 'unverified', current: false });
      expect(off.unavailable).toContain('no active GitHub connection');
      expect(off.latest?.id).toBe(queued.id);
    } finally {
      await q(`UPDATE repositories SET connection_id = $2 WHERE id = $1`, [id, connection]);
    }
  });

  it('a failing suite on the unchanged head is a current observation', async () => {
    const { id, s } = await repository('fresh-fail', FAILING);
    const taskId = await readyTask(id, 'Failing');
    const queued = await request(taskId, ids.hosted!);
    expect(await runCheck(token(queued.id))).toBe('completed');
    const sel = await selection(taskId, ids.hosted!);
    expect(sel).toMatchObject({
      freshness: 'current',
      current: true,
      headSha: git(s.dir, 'rev-parse', 'main'),
    });
    expect(sel.latest!.report).toMatchObject({ outcome: 'failed', passed: false });
    // Pool availability is separate again: the same repository on the pool has no check at all.
    expect(await selection(taskId, ids.pooled!)).toMatchObject({ latest: null, freshness: null });
  });
});

describe.skipIf(!dockerUp)('recovering a check whose worker was lost (ADR-0123)', () => {
  it('the worker claims the check and is lost; recovery waits for the deadline and is refused to others', async () => {
    const { id } = await repository('lost-one', PASSING);
    const taskId = await readyTask(id, 'Lost');
    const queued = await request(taskId, ids.hosted!);
    let release!: () => void;
    held.set('acme/lost-one', new Promise<void>((r) => (release = r)));
    const lostWorker = runCheck(token(queued.id));
    await claimed(queued.id);

    // Before the deadline: still in progress, for recovery and a plain request alike.
    const open = await selection(taskId, ids.hosted!);
    expect(open).toMatchObject({ overdue: false, freshness: null, current: false });
    expect(open.latest).toMatchObject({ id: queued.id, status: 'running' });
    expect((await recover(taskId, queued.id, ids.hosted!).expect(409)).body.code).toBe(
      'baseline_check_in_progress',
    );

    await pastDeadline(queued.id);
    const lost = await selection(taskId, ids.hosted!);
    expect(lost).toMatchObject({ overdue: true, canRequest: true });
    expect(lost.latest).toMatchObject({ id: queued.id, status: 'running' });
    // The auditor sees the same history but cannot queue a replacement.
    expect(await selection(taskId, ids.hosted!, carol)).toMatchObject({
      overdue: true,
      canRequest: false,
    });
    await recover(taskId, queued.id, ids.hosted!, carol).expect(403);
    // Another tenant, another execution environment, a stale profile and no If-Match change nothing.
    await recover(taskId, queued.id, ids.hosted!, bob, { ...bh, 'If-Match': '"0"' }).expect(404);
    await recover(taskId, queued.id, ids.pooled!).expect(404);
    await recover(taskId, randomUUID(), ids.hosted!).expect(404);
    await recover(taskId, queued.id, ids.hosted!, alice, ifm(1)).expect(412);
    await recover(taskId, queued.id, ids.hosted!, alice, h).expect(428);
    await alice
      .post(
        `/v1/tasks/${taskId}/baseline-checks/${queued.id}/recover`,
        { agentId: ids.hosted, force: true },
        ifm(0),
      )
      .expect(400);
    expect(await check(queued.id)).toMatchObject({ status: 'running' });
    expect(await checksOf(id)).toBe(1);

    // A member recovers it from the panel: exactly that check fails, a replacement is queued.
    const r = BaselineCheckRecovery.parse(
      (await recover(taskId, queued.id, ids.hosted!, dave).expect(202)).body,
    );
    expect(r.expired).toMatchObject({ id: queued.id, status: 'failed', report: null });
    expect(r.expired.failureReason).toMatch(/did not finish before its deadline/);
    expect(r.replacement).toMatchObject({
      status: 'queued',
      repositoryId: id,
      execution: 'platform',
    });
    expect(r.replacement.id).not.toBe(queued.id);
    const audit = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE action = 'repository.baseline_check_recovered' AND resource_id = $1`,
      [queued.id],
    );
    expect(audit[0]?.event_metadata).toMatchObject({
      previousStatus: 'running',
      replacementId: r.replacement.id,
    });

    // The lost worker comes back late: its result is refused, the failure stands.
    release();
    expect(await lostWorker).toBe('already-finished');
    expect(await check(queued.id)).toMatchObject({ status: 'failed', report: null });

    // The replacement runs and completes normally.
    expect(await runCheck(token(r.replacement.id))).toBe('completed');
    const after = await selection(taskId, ids.hosted!);
    expect(after).toMatchObject({ overdue: false, freshness: 'current' });
    expect(after.latest?.id).toBe(r.replacement.id);
    // Recovering the old check again is refused: it already ended.
    expect((await recover(taskId, queued.id, ids.hosted!).expect(409)).body.code).toBe(
      'baseline_check_already_finished',
    );
  }, 120_000);

  it('two recovery clicks and a late completion race: exactly one winner', async () => {
    expect(realResult).not.toBeNull();
    let recovered = 0;
    let completed = 0;
    for (let i = 0; i < 4; i++) {
      const name = `race-${i}`;
      const { id } = await repository(name, PASSING);
      const taskId = await readyTask(id, `Race ${i}`);
      const queued = await request(taskId, ids.hosted!);
      held.set(`acme/${name}`, new Promise<void>(() => undefined)); // never returns
      void runCheck(token(queued.id)).catch(() => undefined);
      await claimed(queued.id);
      await pastDeadline(queued.id);
      const [a, b, late] = await Promise.all([
        recover(taskId, queued.id, ids.hosted!),
        recover(taskId, queued.id, ids.hosted!, dave),
        lateComplete(queued.id, realResult!),
      ]);
      const wins = [a, b].filter((x) => x.status === 202);
      const losses = [a, b].filter((x) => x.status !== 202);
      for (const l of losses) {
        expect(l.status).toBe(409);
        expect(l.body.code).toBe('baseline_check_already_finished');
      }
      const final = await check(queued.id);
      if (late) {
        completed += 1;
        expect(wins).toHaveLength(0);
        expect(final.status).toBe('completed');
        expect(await checksOf(id)).toBe(1);
      } else {
        recovered += 1;
        expect(wins).toHaveLength(1);
        expect(final).toMatchObject({ status: 'failed', report: null });
        expect(await checksOf(id)).toBe(2);
      }
    }
    expect(recovered + completed).toBe(4);

    // Completion first, recovery after: the result is kept and nothing is queued.
    const { id } = await repository('race-late', PASSING);
    const taskId = await readyTask(id, 'Late result');
    const queued = await request(taskId, ids.hosted!);
    held.set('acme/race-late', new Promise<void>(() => undefined));
    void runCheck(token(queued.id)).catch(() => undefined);
    await claimed(queued.id);
    await pastDeadline(queued.id);
    expect(await lateComplete(queued.id, realResult!)).toBe(true);
    const refused = await recover(taskId, queued.id, ids.hosted!).expect(409);
    expect(refused.body.code).toBe('baseline_check_already_finished');
    expect(refused.body.detail).toContain('finished after all');
    expect(await checksOf(id)).toBe(1);
    expect((await selection(taskId, ids.hosted!)).latest).toMatchObject({
      id: queued.id,
      status: 'completed',
    });
  }, 120_000);
});

describe('recovery and profile versions (ADR-0123)', () => {
  it('a profile changed since the panel was shown is 412 and the lost check stays open', async () => {
    const { id } = await repository('lost-profile', PASSING);
    const taskId = await readyTask(id, 'Profile moved');
    const queued = await request(taskId, ids.hosted!);
    await pastDeadline(queued.id);
    const cur = RepositoryTestProfile.parse(
      (await alice.get(`/v1/repositories/${id}/test-profile`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/repositories/${id}/test-profile`,
        { runner: 'node_test', timeoutSeconds: 60 },
        ifm(cur.version),
      )
      .expect(200);
    // The panel was loaded at version 0.
    await recover(taskId, queued.id, ids.hosted!).expect(412);
    expect(await check(queued.id)).toMatchObject({ status: 'queued' });
    // Reloaded at the new version, the queued-but-never-picked-up check is recovered.
    const r = BaselineCheckRecovery.parse(
      (await recover(taskId, queued.id, ids.hosted!, alice, ifm(cur.version + 1)).expect(202)).body,
    );
    expect(r.expired.status).toBe('failed');
    expect(r.replacement.profile).toMatchObject({ version: cur.version + 1, timeoutSeconds: 60 });
  });
});
