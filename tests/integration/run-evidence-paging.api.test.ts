import { githubTransport } from '../support/github-transport.js';
import { temporalRpc } from '../support/temporal-rpc.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, RunEventList, RunEvidence, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0149: the run inspector reads a run's timeline in pages by `(run, seq)` and resolves its
 * outcome evidence (pre-publication reports, publication conflict, terminal event, repeated-refusal
 * citations) over the whole timeline, each with the page that holds it. Runs and events are
 * arranged as stored rows (superuser); every read is a real Keycloak user under RLS, and none of
 * them reaches Temporal or GitHub.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let githubBuilt = 0;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};

const h = () => ({ 'X-Tenant-Id': tenant });
async function inspect(path: string, user: ApiClient) {
  const legacy = await user.get(path, h()).expect(200);
  const account = user === carol ? 'carol@alpha.test' : 'alice@alpha.test';
  const rust = await client(native.publicUrl, account).get(path, h()).expect(200);
  expect(rust.body).toEqual(legacy.body);
  expect(rust.headers.etag).toEqual(legacy.headers.etag);
  return rust.body;
}
const page = async (run: string, q = '', c: ApiClient = alice) =>
  RunEventList.parse(await inspect(`/v1/agent-runs/${run}/events${q}`, c));
const evidence = async (run: string, c: ApiClient = alice) =>
  RunEvidence.parse(await inspect(`/v1/agent-runs/${run}/evidence`, c));

async function agent(t: string, company: string, by: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [t, company, `sha256:${'a'.repeat(64)}`, by],
    )
  ).rows[0]!.id;
}

/** A failed run as the runtime records it (stored rows only). */
async function run(t: string, company: string, project: string, task: string, agentId: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               'failed','failed',now() - interval '3 minutes',now() - interval '2 minutes',now())
       RETURNING id`,
      [
        t,
        company,
        project,
        task,
        agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
}

/** Ordinary tool events at each sequence in [from, to], skipping `skip`. */
async function filler(
  t: string,
  company: string,
  runId: string,
  from: number,
  to: number,
  skip: number[] = [],
) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'TOOL_SUCCEEDED', '{"tool":"read_file"}'::jsonb
       FROM generate_series($4::int, $5::int) g WHERE g <> ALL($6::int[])`,
    [t, company, runId, from, to, skip],
  );
}
async function event(
  runId: string,
  seq: number,
  type: string,
  payload: unknown,
  t = tenant,
  company = p.company,
) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [t, company, runId, seq, type, JSON.stringify(payload)],
  );
}

let deniedTemporal: Awaited<ReturnType<typeof temporalRpc>> | undefined;
const workflowCalls: string[] = [];

let deniedGitHub: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  deniedGitHub = await githubTransport((_, response) => {
    githubBuilt++;
    response.writeHead(503).end();
  });
  deniedTemporal = await temporalRpc((method) => {
    workflowCalls.push(method);
    return { code: 12 };
  });
  const env = { ...deniedGitHub.env, TEMPORAL_ADDRESS: deniedTemporal.address };
  native = await startNative(db.runtimeUrl, env);
  api = await startRustApi(db, { env });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'run-evidence');
  bobTenant = await createTenant(bob, 'run-evidence-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  ids.agent = await agent(tenant, p.company, ids.alice);
  const task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Late evidence' }, h())
        .expect(201)
    ).body,
  ).id;

  // Run "late": 599 ordinary events (sequence 50 never recorded), then the outcome evidence
  // past the first page of 500: two refused calls on either side of the page boundary, a
  // pre-publication report, a publication conflict and the terminal failure citing them.
  runs.late = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await filler(tenant, p.company, runs.late, 0, 599, [10, 50, 520, 550, 560]);
  await event(runs.late, 10, 'TOOL_REJECTED', { tool: 'read_file', reason: 'path refused' });
  await event(runs.late, 520, 'TOOL_REJECTED', { tool: 'read_file', reason: 'path refused' });
  await event(runs.late, 550, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    exitCode: 1,
    report: { outcome: 'failed', tests: 12, failed: 2 },
  });
  await event(runs.late, 560, 'PUBLICATION_CONFLICT', { message: 'a moved branch' });
  await event(runs.late, 700, 'RUN_FAILED', {
    reason: 'repeated refusal',
    repeatedRefusal: { tool: 'read_file', code: 'path_refused', seqs: [10, 520, 50, 999] },
  });

  // Run "small": five events, for paging with a live append.
  runs.small = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await filler(tenant, p.company, runs.small, 0, 4);

  // Run "legacy": a historical failure whose citation carries only sequences, one of them a
  // sequence recorded by another run (run "late") and not by this one.
  runs.legacy = await run(tenant, p.company, p.commerceProject, task, ids.agent);
  await filler(tenant, p.company, runs.legacy, 0, 2);
  await event(runs.legacy, 3, 'RUN_FAILED', { reason: 'old', repeatedRefusal: { seqs: [1, 520] } });

  // Another tenant's run.
  const bAgent = await agent(bobTenant, bp.company, ids.bob);
  const bTask = Task.parse(
    (
      await bob
        .post(
          `/v1/projects/${bp.commerceProject}/tasks`,
          { title: 'Other' },
          { 'X-Tenant-Id': bobTenant },
        )
        .expect(201)
    ).body,
  ).id;
  runs.foreign = await run(bobTenant, bp.company, bp.commerceProject, bTask, bAgent);
  await event(runs.foreign, 0, 'RUN_QUEUED', {}, bobTenant, bp.company);
}, 180_000);

afterAll(async () => {
  await deniedGitHub?.close();
  await deniedTemporal?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run timeline paging (ADR-0149)', () => {
  it('pages by sequence with positions, tolerating the gap, and returns the later page', async () => {
    const first = await page(runs.late);
    expect(first.items).toHaveLength(500);
    expect(first.position).toBe(0);
    expect(first.previous).toBeNull();
    expect(first.hasMore).toBe(true);
    // Sequence 50 was never recorded: the 500th event is sequence 500.
    expect(first.items.some((e) => e.seq === 50)).toBe(false);
    expect(first.next).toBe(500);
    expect(first.items.some((e) => e.seq === 550)).toBe(false);

    const second = await page(runs.late, `?after=${first.next}`);
    expect(second.position).toBe(500);
    expect(second.previous).toBe(-1);
    expect(second.hasMore).toBe(false);
    expect(second.items.map((e) => e.seq)).toEqual(expect.arrayContaining([520, 550, 560, 700]));
    expect(second.items.at(-1)!.seq).toBe(700);
    expect(second.next).toBe(700);
  });

  it('shows an event appended while a reader pages after the last observed sequence', async () => {
    const a = await page(runs.small, '?limit=2');
    expect(a.items.map((e) => e.seq)).toEqual([0, 1]);
    expect(a.hasMore).toBe(true);
    const b = await page(runs.small, `?after=${a.next}&limit=2`);
    expect(b.items.map((e) => e.seq)).toEqual([2, 3]);
    expect(b.previous).toBe(-1);
    // Appended live, with a gap in the sequence (6 never recorded).
    await event(runs.small, 5, 'TOOL_SUCCEEDED', { tool: 'read_file' });
    await event(runs.small, 7, 'RUN_FAILED', { reason: 'stopped' });
    const c = await page(runs.small, `?after=${b.next}&limit=2`);
    expect(c.items.map((e) => e.seq)).toEqual([4, 5]);
    expect(c.position).toBe(4);
    expect(c.previous).toBe(1);
    expect(c.hasMore).toBe(true);
    const d = await page(runs.small, `?after=${c.next}&limit=2`);
    expect(d.items.map((e) => e.seq)).toEqual([7]);
    expect(d.hasMore).toBe(false);
    // Nothing after the end: an empty page that stays where it is.
    const e = await page(runs.small, `?after=${d.next}`);
    expect(e.items).toEqual([]);
    expect(e.next).toBe(7);
    expect(e.position).toBe(7);
  });

  it('refuses an invalid page request', async () => {
    for (const query of [
      'limit=0',
      'limit=501',
      'after=-2',
      'cursor=x',
      'after=x&limit=1.4',
      'limit=2&limit=2',
    ]) {
      const path = `/v1/agent-runs/${runs.small}/events?${query}`;
      const old = await alice.get(path, h()).expect(400);
      const rust = await client(native.publicUrl, 'alice@alpha.test').get(path, h()).expect(400);
      expect(rust.body.errors).toEqual(old.body.errors);
      expect(rust.body.detail).toEqual(old.body.detail);
    }
  });
});

describe('run outcome evidence (ADR-0149)', () => {
  it('resolves the report, conflict and terminal failure beyond the first page, with their page', async () => {
    const ev = await evidence(runs.late);
    expect(ev.pageSize).toBe(500);
    expect(ev.eventCount).toBe(600);
    expect(ev.lastSeq).toBe(700);
    expect(ev.testReports.map((r) => r.place)).toEqual([
      { seq: 550, position: 550, pageAfter: 500 },
    ]);
    expect(ev.testReports[0]!.event.payload.report).toEqual({
      outcome: 'failed',
      tests: 12,
      failed: 2,
    });
    expect(ev.conflict?.place).toEqual({ seq: 560, position: 560, pageAfter: 500 });
    expect(ev.terminal?.event.type).toBe('RUN_FAILED');
    expect(ev.terminal?.place).toEqual({ seq: 700, position: 600, pageAfter: 500 });
    // The page each link opens holds the cited event.
    const opened = await page(runs.late, `?after=${ev.terminal!.place.pageAfter}`);
    expect(opened.items.some((e) => e.seq === 700)).toBe(true);
    expect(opened.items.some((e) => e.seq === 550)).toBe(true);
  });

  it('resolves a refusal whose cited calls span pages, and says which were never recorded', async () => {
    const { refusal } = await evidence(runs.late);
    expect(refusal).toEqual({
      tool: 'read_file',
      code: 'path_refused',
      cited: [
        { seq: 10, place: { seq: 10, position: 11, pageAfter: -1 } },
        { seq: 520, place: { seq: 520, position: 520, pageAfter: 500 } },
        { seq: 50, place: null },
        { seq: 999, place: null },
      ],
    });
    expect((await page(runs.late)).items.some((e) => e.seq === 10)).toBe(true);
    expect((await page(runs.late, '?after=500')).items.some((e) => e.seq === 520)).toBe(true);
  });

  it('opens a historical citation at its recorded sequence, within its own run only', async () => {
    const { refusal, terminal } = await evidence(runs.legacy);
    expect(terminal?.place).toEqual({ seq: 3, position: 4, pageAfter: -1 });
    // Sequence 520 exists in run "late" but not in this run: not resolved across runs.
    expect(refusal).toEqual({
      tool: null,
      code: null,
      cited: [
        { seq: 1, place: { seq: 1, position: 2, pageAfter: -1 } },
        { seq: 520, place: null },
      ],
    });
  });

  it('an auditor reads the timeline and evidence; nothing for a run with none', async () => {
    expect((await evidence(runs.late, carol)).terminal?.place.seq).toBe(700);
    expect((await page(runs.late, '', carol)).items).toHaveLength(500);
  });

  it('another tenant’s run is not found, and a non-member is refused', async () => {
    const reader = client(native.publicUrl, 'alice@alpha.test');
    const outsider = client(native.publicUrl, 'bob@beta.test');
    for (const path of ['events', 'evidence']) {
      // A run of another tenant, under the reader's own tenant.
      await reader.get(`/v1/agent-runs/${runs.foreign}/${path}`, h()).expect(404);
      // The other tenant's owner cannot read this tenant's run under their own tenant.
      await outsider
        .get(`/v1/agent-runs/${runs.late}/${path}`, { 'X-Tenant-Id': bobTenant })
        .expect(404);
      // Nor under this tenant, where they are not a member.
      const r = await outsider.get(`/v1/agent-runs/${runs.late}/${path}`, h());
      expect([403, 404]).toContain(r.status);
      expect(r.body.items).toBeUndefined();
      // An unknown run.
      await reader.get(`/v1/agent-runs/${randomUUID()}/${path}`, h()).expect(404);
    }
  });

  it('opening or refreshing the inspector makes no worker or provider call', async () => {
    const beforeCalls = [...workflowCalls];
    const jobs = async () =>
      Number((await db.su.query<{ n: string }>('SELECT count(*) AS n FROM pool_jobs')).rows[0]!.n);
    const before = { jobs: await jobs(), github: githubBuilt };
    for (let i = 0; i < 2; i += 1)
      for (const path of [
        '',
        '/events',
        '/events?after=500',
        '/evidence',
        '/review-feedback',
        '/brief',
        '/outcome-check',
      ]) {
        const r = await alice.get(`/v1/agent-runs/${runs.late}${path}`, h());
        expect([200, 404]).toContain(r.status);
      }
    expect(workflowCalls).toEqual(beforeCalls);
    expect(githubBuilt).toBe(before.github);
    expect(await jobs()).toBe(before.jobs);
  });
});
