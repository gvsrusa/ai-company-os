import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, RequirementLinkCandidatePage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Searchable requirement evidence (WORK-004): link candidates come from the requirement's
 * project only, say which ones are already linked (directly) or already in the trace (through
 * a linked task), search by PR number, title and revision prefix, page with a bound cursor,
 * and follow the same access rules as adding a link.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeDave: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);

const candidates = async (query: string, who = dave) => {
  const path = `/v1/requirements/${ids.req}/link-candidates?${query}`;
  const rust = who === alice ? client(native.publicUrl, 'alice@alpha.test') : nativeDave;
  const [old, current] = await Promise.all([who, rust].map((c) => c.get(path, h).expect(200)));
  expect(current.text).toBe(old.text);
  expect(current.headers.etag).toBe(old.headers.etag);
  return RequirementLinkCandidatePage.parse(current.body);
};
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  nativeDave = client(native.publicUrl, 'dave@alpha.test');
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'candidates-tenant');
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
  ids.alice = await me(alice);
  const task = async (title: string, project: string) =>
    (await dave.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body.id as string;
  ids.refund = await task('Refund export', p.commerceProject);
  ids.checkout = await task('Checkout flow', p.commerceProject);
  ids.insights = await task('Insights report', p.analyticsProject);
  ids.req = (
    await dave
      .post(`/v1/projects/${p.commerceProject}/requirements`, { statement: 'Refunds export' }, h)
      .expect(201)
  ).body.id;

  // An interface version of the analytics application (another project's contract).
  const analyticsIface = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/interfaces`,
        { slug: 'metrics', name: 'Metrics' },
        h,
      )
      .expect(201)
  ).body.id;
  ids.metricsV1 = (
    await alice
      .post(
        `/v1/interfaces/${analyticsIface}/versions`,
        {
          semanticVersion: '1.0.0',
          environments: ['staging'],
          requiredScopes: ['metrics.read'],
          contract: ordersV1(),
        },
        h,
      )
      .expect(201)
  ).body.id;

  // Arrange (superuser): repositories, an agent, one finished run per task and its PR.
  const repo = async (app: string, name: string) =>
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
         VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6) RETURNING id`,
        [tenant, p.company, app, name, `file:///srv/git/acme/${name}`, ids.alice],
      )
    ).rows[0]!.id;
  const commerceRepo = await repo(p.commerceApp, 'orders');
  const analyticsRepo = await repo(p.analyticsApp, 'analytics');
  const agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'cand-agent','Cand','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  const runAndPr = async (taskId: string, repoId: string, n: number, head: string) => {
    const run = (
      await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
         SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
        [taskId, agent, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
      )
    ).rows[0]!.id;
    const pr = (
      await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now()) RETURNING id`,
        [
          tenant,
          p.company,
          repoId,
          taskId,
          run,
          n,
          `https://github.com/acme/orders/pull/${n}`,
          `feature-${n}`,
          head,
          sha('0'),
        ],
      )
    ).rows[0]!.id;
    return { run, pr };
  };
  const refund = await runAndPr(ids.refund, commerceRepo, 7, `abc1234${'e'.repeat(33)}`);
  const checkout = await runAndPr(ids.checkout, commerceRepo, 8, sha('d'));
  const insights = await runAndPr(ids.insights, analyticsRepo, 9, `abc1234${'f'.repeat(33)}`);
  ids.pr7 = refund.pr;
  ids.pr8 = checkout.pr;
  ids.pr9 = insights.pr;
  const evidence = async (type: string, subject: string, evidenceType: string, origin: string) =>
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [tenant, p.company, type, subject, evidenceType, origin, ids.alice],
      )
    ).rows[0]!.id;
  ids.evPr7 = await evidence('pull_request', refund.pr, 'ci_check', 'ci:orders');
  ids.evRun8 = await evidence('run', checkout.run, 'provider_test', 'ci:checkout');
  ids.evOther = await evidence('task', ids.insights, 'consumer_test', 'ci:insights');

  // Bob's tenant, for cross-tenant probes.
  ids.bobTenant = await createTenant(bob, 'candidates-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('requirement link candidates (WORK-004)', () => {
  it('offers only pull requests of the requirement’s project', async () => {
    const page = await candidates('type=pull_request');
    expect(page.items.map((x) => x.title).sort()).toEqual(['#7', '#8']);
    expect(page.items.map((x) => x.id)).not.toContain(ids.pr9);
    expect(page.items[0]).toMatchObject({
      subjectType: 'pull_request',
      status: 'open',
      linkId: null,
      inherited: false,
    });
    expect(page.items.find((x) => x.id === ids.pr7)?.detail).toBe(
      'feature-7 at abc1234, for "Refund export"',
    );
    expect(page.nextCursor).toBeNull();
  });

  it('searches by PR number, revision prefix and task title', async () => {
    for (const q of ['7', '%237', 'abc12', 'ABC1234', 'refund'])
      expect((await candidates(`type=pull_request&q=${q}`)).items.map((x) => x.id)).toEqual([
        ids.pr7,
      ]);
    // A LIKE wildcard is a literal character, not "match anything".
    expect((await candidates('type=pull_request&q=%25')).items).toEqual([]);
    expect((await candidates('type=task&q=check')).items.map((x) => x.id)).toEqual([ids.checkout]);
    // Every word must match, in any order and any field.
    expect((await candidates('type=task&q=export%20REFUND')).items.map((x) => x.id)).toEqual([
      ids.refund,
    ]);
    expect((await candidates('type=task&q=export%20checkout')).items).toEqual([]);
    expect(
      (await candidates('type=pull_request&q=feature%20abc1234')).items.map((x) => x.id),
    ).toEqual([ids.pr7]);
  });

  it('offers interface versions of applications the project owns', async () => {
    const all = await candidates('type=interface_version');
    expect(all.items.map((x) => [x.id, x.title, x.status])).toEqual([
      [p.ordersV1, 'Commerce API: Orders API 1.0.0', 'active'],
    ]);
    expect(all.items[0]?.detail).toMatch(/^openapi, sha256:[0-9a-f]{12}$/);
    const digest = all.items[0]!.detail.split('sha256:')[1]!.slice(0, 6);
    for (const q of ['orders', '1.0', digest, `sha256:${digest}`])
      expect((await candidates(`type=interface_version&q=${q}`)).items.map((x) => x.id)).toEqual([
        p.ordersV1,
      ]);
    expect((await candidates('type=interface_version&q=metrics')).items).toEqual([]);
  });

  it('flags linked records and keeps direct and inherited apart', async () => {
    const link = (subjectType: string, subjectId: string) =>
      dave
        .post(`/v1/requirements/${ids.req}/links`, { subjectType, subjectId }, h)
        .expect(201)
        .then((r) => r.body.id as string);
    const taskLink = await link('task', ids.refund);
    const tasks = await candidates('type=task');
    expect(tasks.items.map((x) => [x.id, x.linkId])).toEqual([
      [ids.checkout, null],
      [ids.refund, taskLink],
    ]);
    // PR #7 belongs to the linked task: in the trace, but not linked directly.
    let prs = await candidates('type=pull_request');
    expect(prs.items.map((x) => [x.title, x.linkId, x.inherited])).toEqual([
      ['#8', null, false],
      ['#7', null, true],
    ]);
    const prLink = await link('pull_request', ids.pr8);
    prs = await candidates('type=pull_request');
    expect(prs.items.map((x) => [x.title, x.linkId, x.inherited])).toEqual([
      ['#8', prLink, false],
      ['#7', null, true],
    ]);
    // Evidence on the linked task's PR is inherited; on another task's run it is not; on the
    // other project's task it is not offered at all.
    const ev = await candidates('type=evidence');
    // Publishing the project's interface version recorded evidence on it: also a candidate.
    expect(ev.items.filter((x) => x.detail.endsWith('on interface version'))).not.toEqual([]);
    expect(
      ev.items
        .filter((x) => [ids.evRun8, ids.evPr7].includes(x.id))
        .map((x) => [x.id, x.linkId, x.inherited, x.status]),
    ).toEqual([
      [ids.evRun8, null, false, null],
      [ids.evPr7, null, true, null],
    ]);
    expect(ev.items.map((x) => x.id)).not.toContain(ids.evOther);
    const evLink = await link('evidence', ids.evPr7);
    expect(
      (await candidates('type=evidence&q=ci_check')).items.map((x) => [
        x.id,
        x.linkId,
        x.inherited,
      ]),
    ).toEqual([[ids.evPr7, evLink, true]]);
  });

  it('pages newest first with a cursor bound to the type and query', async () => {
    const first = await candidates('type=task&limit=1');
    expect(first.items.map((x) => x.id)).toEqual([ids.checkout]);
    expect(first.nextCursor).not.toBeNull();
    const c = encodeURIComponent(first.nextCursor!);
    const second = await candidates(`type=task&limit=1&cursor=${c}`);
    expect(second.items.map((x) => x.id)).toEqual([ids.refund]);
    expect(second.nextCursor).toBeNull();
    // The cursor cannot be replayed against another type or search.
    const problem = await dave
      .get(`/v1/requirements/${ids.req}/link-candidates?type=pull_request&limit=1&cursor=${c}`, h)
      .expect(400);
    expect(problem.body.code).toBe('invalid_cursor');
    await dave
      .get(`/v1/requirements/${ids.req}/link-candidates?type=task&q=x&cursor=${c}`, h)
      .expect(400);
  });

  it('validates the query strictly', async () => {
    await nativeDave.get(`/v1/requirements/${ids.req}/link-candidates`, h).expect(400);
    await nativeDave
      .get(`/v1/requirements/${ids.req}/link-candidates?type=pull_req`, h)
      .expect(400);
    await nativeDave
      .get(`/v1/requirements/${ids.req}/link-candidates?type=task&limit=51`, h)
      .expect(400);
    await nativeDave
      .get(`/v1/requirements/${ids.req}/link-candidates?type=task&extra=1`, h)
      .expect(400);
    await nativeDave.get(`/v1/requirements/not-a-uuid/link-candidates?type=task`, h).expect(400);
  });

  it('follows the link-write rules: members yes, auditors no', async () => {
    await candidates('type=task', alice);
    const denied = await carol
      .get(`/v1/requirements/${ids.req}/link-candidates?type=task`, h)
      .expect(403);
    expect(denied.body.code).toBe('forbidden');
  });

  it('does not disclose another tenant’s requirement, or a missing one', async () => {
    const path = `/v1/requirements/${ids.req}/link-candidates?type=task`;
    await bob.get(path, bh).expect(404);
    await alice.get(path, bh).expect(404);
    // Not a member of this tenant: 404 as well, nothing disclosed.
    await bob.get(path, h).expect(404);
    await nativeDave
      .get(`/v1/requirements/${randomUUID()}/link-candidates?type=task`, h)
      .expect(404);
  });

  it('a superseded requirement offers nothing to link', async () => {
    await dave
      .post(
        `/v1/requirements/${ids.req}/supersede`,
        { kind: 'drop', reason: 'No longer needed' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    await nativeDave.get(`/v1/requirements/${ids.req}/link-candidates?type=task`, h).expect(409);
  });
});
