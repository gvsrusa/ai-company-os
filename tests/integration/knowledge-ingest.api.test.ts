import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AssetGraph,
  AssetRelation,
  ChangeProposal,
  InvitationCreated,
  KnowledgeIngestFailureList,
  KnowledgeItem,
  KnowledgeSearchResult,
  Task,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
import {
  GitHubRepositoryService,
  signGitHubPayload,
  tenantSecretPrefix,
} from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * KNW-004/005/007/010, LIF-011: catalog-derived and declared asset relations with a cycle-safe
 * graph, indirect consumers in change proposals, automatic knowledge from accepted work and
 * published contracts, supersede and stale invalidation, recorded ingestion failures, and
 * tenant isolation of every new route.
 */
let transport: Awaited<ReturnType<typeof githubTransport>>;
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const webhookSecret = `test-only-webhook-secret-${randomUUID()}`;
const prHead = 'd'.repeat(40);
/** Process environment this file changes; restored in afterAll so later files see the original. */
const savedSharedRefs = process.env.SHARED_SECRET_REFS;
const setSecretVars: string[] = [];
const defaultHead = 'e'.repeat(40);

/**
 * A local stand-in for the GitHub REST API: the real adapter (GitHubRepositoryService) talks
 * HTTP to it. PR #7 of acme/orders was squash-merged an hour ago, so the default branch head is
 * a different commit from the PR head.
 */
const github = {
  server: undefined as Server | undefined,
  url: '',
  calls: [] as string[],
  mergedAt: new Date(Date.now() - 3_600_000).toISOString(),
};
const ghRoutes: Record<string, () => unknown> = {
  'GET /repos/acme/orders/pulls/7': () => ({
    number: 7,
    html_url: 'https://github.com/acme/orders/pull/7',
    state: 'closed',
    merged_at: github.mergedAt,
    head: { ref: 'export', sha: prHead },
    base: { ref: 'main' },
  }),
  [`GET /repos/acme/orders/commits/${prHead}/check-runs`]: () => ({ check_runs: [] }),
  'GET /repos/acme/orders': () => ({
    id: 42,
    name: 'orders',
    owner: { login: 'acme' },
    default_branch: 'main',
    private: true,
  }),
  'GET /repos/acme/orders/git/ref/heads/main': () => ({ object: { sha: defaultHead } }),
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const ok = async (r: Promise<{ status: number; body: { id: string } }>, status = 201) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id;
};
const graph = async (type: string, id: string, q = '') =>
  AssetGraph.parse(
    await compareApiRead(migrated.get(alice)!, alice, `/v1/assets/${type}/${id}/graph${q}`, h),
  );
const search = async (q: string) =>
  KnowledgeSearchResult.parse(
    (await alice.get(`/v1/companies/${p.company}/knowledge/search?${q}`, h).expect(200)).body,
  ).items;
const item = async (id: string) =>
  KnowledgeItem.parse((await alice.get(`/v1/knowledge/${id}`, h).expect(200)).body);
const failures = async () =>
  KnowledgeIngestFailureList.parse(
    await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/companies/${p.company}/knowledge/ingest-failures`,
      h,
    ),
  ).items;
/** A compatible change: an extra read-only path. */
const ordersWithPing = () => {
  const c = ordersV1() as { paths: Record<string, unknown> };
  c.paths['/ping'] = {
    get: { operationId: 'ping', summary: 'Liveness', responses: { '204': { description: 'ok' } } },
  };
  return c;
};
/** v2 removes `currency` from Order responses: breaking for consumers that read it. */
const ordersBreaking = () => {
  const c = ordersV1() as {
    components: { schemas: { Order: { required: string[]; properties: Record<string, unknown> } } };
  };
  c.components.schemas.Order.required = c.components.schemas.Order.required.filter(
    (r) => r !== 'currency',
  );
  delete c.components.schemas.Order.properties.currency;
  return c;
};
/** Arrange: drive a task to in_review the way a finished run would (superuser, legal moves). */
const toReview = async (id: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [id, s]);
  return TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task;
};
/** Arrange: evidence a run or CI would have recorded for the task (superuser). */
const evidenceFor = async (taskId: string) =>
  (
    await db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, artifact_uri, content_sha256, verifier_id)
       VALUES ($1,$2,'task',$3,'ci_check','github:check-runs','https://github.com/acme/orders/actions/runs/1',$4,$5) RETURNING id`,
      [p.tenant, p.company, taskId, `sha256:${'ab'.repeat(32)}`, ids.alice],
    )
  ).rows[0]!.id;
/**
 * Alice accepts her own task. Others here may review work, so she names herself reviewer first
 * (owners may; ADR-0061), which is what lets the creator accept.
 */
const accept = async (t: { id: string; version: number }) => {
  const named = (
    await alice
      .patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.alice }, ifm(t.version))
      .expect(200)
  ).body as { version: number };
  return TaskTransitionResult.parse(
    (
      await alice
        .at(native.publicUrl)
        .post(
          `/v1/tasks/${t.id}/transitions`,
          { to: 'accepted', reason: 'verified' },
          ifm(named.version),
        )
        .expect(200)
    ).body,
  );
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    github.calls.push(route);
    const body = ghRoutes[route]?.();
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? { message: 'Not Found' }));
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'ingest-tenant');
  native = await startNative(db.runtimeUrl, {
    ...transport.env,
    [tenantSecretPrefix(tenant) + 'GH_TOKEN']: 'test-only-token',
  });
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = await me(alice);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'ingest-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // Analytics consumes Orders and publishes Insights; Reporting consumes Insights.
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: p.ordersV1, environment: 'staging' },
      h,
    )
    .expect(201);
  ids.insights = await ok(
    alice.post(
      `/v1/applications/${p.analyticsApp}/interfaces`,
      { slug: 'insights', name: 'Insights API' },
      h,
    ),
  );
  const insightsContract = ordersV1() as { info: { title: string } };
  insightsContract.info.title = 'Insights API';
  ids.insightsV1 = await ok(
    alice
      .at(native.publicUrl)
      .post(
        `/v1/interfaces/${ids.insights}/versions`,
        { semanticVersion: '1.0.0', environments: ['staging'], contract: insightsContract },
        h,
      ),
  );
  const app = (await alice.get(`/v1/applications/${p.analyticsApp}`, h).expect(200)).body as {
    product: { id: string };
  };
  ids.insightsProduct = app.product.id;
  ids.reporting = await ok(
    alice.post(
      `/v1/companies/${p.company}/applications`,
      {
        slug: 'reporting',
        name: 'Reporting',
        productId: ids.insightsProduct,
        owningProjectId: p.analyticsProject,
      },
      h,
    ),
  );
  await alice
    .post(
      `/v1/applications/${ids.reporting}/dependencies`,
      { interfaceVersionId: ids.insightsV1, environment: 'staging' },
      h,
    )
    .expect(201);
  ids.facts = await ok(
    alice.post(
      `/v1/applications/${p.analyticsApp}/data-assets`,
      { slug: 'order-facts', name: 'Order facts' },
      h,
    ),
  );
  ids.ordersTable = await ok(
    alice.post(
      `/v1/applications/${p.commerceApp}/data-assets`,
      { slug: 'orders-table', name: 'Orders table' },
      h,
    ),
  );
  ids.bobAsset = await ok(
    bob.post(
      `/v1/applications/${bp.commerceApp}/data-assets`,
      { slug: 'bob-table', name: 'Bob table' },
      bh,
    ),
  );
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api.close();
  await db.drop();
  await new Promise((r) => github.server?.close(r));
  for (const name of setSecretVars) Reflect.deleteProperty(process.env, name);
  if (savedSharedRefs === undefined) delete process.env.SHARED_SECRET_REFS;
  else process.env.SHARED_SECRET_REFS = savedSharedRefs;
});

describe('asset relations (KNW-004)', () => {
  it('derives relations from catalog records as they are written', async () => {
    const g = await graph('application', p.analyticsApp, '?depth=1&direction=down');
    expect(g.truncated).toBe(false);
    const rel = (relation: string, toId: string) =>
      g.edges.find(
        (e) => e.fromId === p.analyticsApp && e.relation === relation && e.toId === toId,
      );
    expect(rel('consumes', p.ordersInterface)).toMatchObject({
      origin: 'catalog',
      toType: 'interface',
    });
    expect(rel('consumes', p.ordersInterface)?.evidenceId).toBeTruthy();
    expect(rel('produces', ids.insights)).toBeTruthy();
    expect(rel('produces', ids.facts)).toMatchObject({ toType: 'data_asset' });
    expect(g.nodes.find((n) => n.id === p.analyticsApp)).toMatchObject({
      depth: 0,
      name: 'Analytics Service',
    });
    expect(g.nodes.find((n) => n.id === p.ordersInterface)).toMatchObject({
      type: 'interface',
      name: 'Orders API',
      depth: 1,
    });

    const up = await graph('interface', p.ordersInterface, '?depth=2&direction=up');
    // Orders is produced by Commerce and consumed by Analytics; both sit in a product.
    expect(up.nodes.map((n) => [n.type, n.depth]).sort()).toEqual(
      [
        ['application', 1],
        ['application', 1],
        ['interface', 0],
        ['product', 2],
        ['product', 2],
      ].sort(),
    );
  });

  it('declares lineage with validation, idempotency and conflicts', async () => {
    const body = {
      fromType: 'data_asset',
      fromId: ids.facts,
      relation: 'derives_from',
      toType: 'interface',
      toId: p.ordersInterface,
    };
    const first = await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/asset-relations`, body, {
        ...h,
        'Idempotency-Key': 'lineage-1',
      })
      .expect(201);
    const r = AssetRelation.parse(first.body);
    expect(r).toMatchObject({ origin: 'declared', relation: 'derives_from', evidenceId: null });
    const replay = await dave
      .post(`/v1/companies/${p.company}/asset-relations`, body, {
        ...h,
        'Idempotency-Key': 'lineage-1',
      })
      .expect(201);
    expect(replay.body).toEqual(first.body);
    await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/asset-relations`, body, h)
      .expect(409);
    // Only lineage can be declared; catalog relations are implied by records.
    await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, relation: 'consumes' }, h)
      .expect(400);
    await migrated
      .get(dave)!
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, fromType: 'application', fromId: p.analyticsApp },
        h,
      )
      .expect(400);
    await migrated
      .get(dave)!
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.facts },
        h,
      )
      .expect(400);
    await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, extra: true }, h)
      .expect(400);
    // An asset of another tenant, a missing asset and foreign evidence are not found.
    await migrated
      .get(dave)!
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.bobAsset },
        h,
      )
      .expect(404);
    await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, toId: randomUUID() }, h)
      .expect(404);
    await migrated
      .get(dave)!
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.ordersTable, evidenceId: randomUUID() },
        h,
      )
      .expect(404);
    // Auditors read the graph but cannot declare.
    await migrated
      .get(carol)!
      .post(`/v1/companies/${p.company}/asset-relations`, body, h)
      .expect(403);
    await carol.get(`/v1/assets/data_asset/${ids.facts}/graph`, h).expect(200);
    const audit = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'asset_relation.declared' AND resource_id = $1`,
      [r.id],
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('traverses a lineage cycle without looping and bounds depth', async () => {
    const declare = (from: string, to: string) =>
      migrated
        .get(alice)!
        .post(
          `/v1/companies/${p.company}/asset-relations`,
          {
            fromType: 'data_asset',
            fromId: from,
            relation: 'derives_from',
            toType: 'data_asset',
            toId: to,
          },
          h,
        )
        .expect(201);
    await declare(ids.ordersTable, ids.facts);
    await declare(ids.facts, ids.ordersTable); // cycle: facts ⇄ orders table
    const down = await graph('data_asset', ids.ordersTable, '?depth=4&direction=down');
    expect(down.nodes.map((n) => [n.id, n.depth])).toEqual([
      [ids.ordersTable, 0],
      [ids.facts, 1],
      [p.ordersInterface, 2],
    ]);
    expect(
      down.edges.filter((e) => e.relation === 'derives_from').map((e) => [e.fromId, e.toId]),
    ).toEqual(
      expect.arrayContaining([
        [ids.ordersTable, ids.facts],
        [ids.facts, ids.ordersTable],
        [ids.facts, p.ordersInterface],
      ]),
    );
    const up = await graph('data_asset', ids.facts, '?depth=4&direction=up');
    expect(new Set(up.nodes.map((n) => n.id)).size).toBe(up.nodes.length);
    expect(up.nodes.find((n) => n.id === ids.ordersTable)?.depth).toBe(1);
    expect(up.nodes.find((n) => n.id === p.analyticsApp)?.depth).toBe(1);
    await alice.get(`/v1/assets/data_asset/${ids.facts}/graph?depth=5`, h).expect(400);
    await alice.get(`/v1/assets/data_asset/${ids.facts}/graph?direction=sideways`, h).expect(400);
    await alice.get(`/v1/assets/widget/${ids.facts}/graph`, h).expect(400);
    await alice.get(`/v1/assets/deployment/${ids.facts}/graph`, h).expect(404);
    // The type is part of the identity: a data asset id is not an application.
    await alice.get(`/v1/assets/application/${ids.facts}/graph`, h).expect(404);
  });
});

describe('impact traversal (KNW-007, LIF-011)', () => {
  it('lists indirect consumers with their path and keeps the coverage note', async () => {
    const proposal = ChangeProposal.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/interfaces/${p.ordersInterface}/change-proposals`,
            { semanticVersion: '2.0.0', contract: ordersBreaking() },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(proposal.knownConsumers.map((c) => c.consumerApplicationId)).toEqual([p.analyticsApp]);
    expect(proposal.coverageNote).toMatch(/Only registered consumers are known/);
    const reporting = proposal.indirectConsumers.find((c) => c.assetId === ids.reporting);
    expect(reporting).toMatchObject({ assetType: 'application', name: 'Reporting', depth: 2 });
    expect(reporting?.path).toEqual([
      {
        fromType: 'application',
        fromId: p.analyticsApp,
        relation: 'consumes',
        toType: 'interface',
        toId: p.ordersInterface,
      },
      {
        fromType: 'application',
        fromId: p.analyticsApp,
        relation: 'produces',
        toType: 'interface',
        toId: ids.insights,
      },
      {
        fromType: 'application',
        fromId: ids.reporting,
        relation: 'consumes',
        toType: 'interface',
        toId: ids.insights,
      },
    ]);
    // Lineage: the order facts derive from Orders directly; the orders table through them.
    expect(proposal.indirectConsumers.find((c) => c.assetId === ids.facts)).toMatchObject({
      assetType: 'data_asset',
      depth: 1,
    });
    expect(proposal.indirectConsumers.find((c) => c.assetId === ids.ordersTable)?.depth).toBe(2);
    // Direct consumers are not repeated; indirect consumers get no migration tasks.
    expect(proposal.indirectConsumers.some((c) => c.assetId === p.analyticsApp)).toBe(false);
    expect(proposal.knownConsumers[0]?.migrationTaskId).toBeTruthy();
    const again = ChangeProposal.parse(
      (await dave.get(`/v1/change-proposals/${proposal.id}`, h).expect(200)).body,
    );
    expect(again.indirectConsumers).toEqual(proposal.indirectConsumers);
  });
});

describe('automatic ingestion and invalidation (KNW-005, KNW-010)', () => {
  it('records an API-spec fact on publish and supersedes it on the next version', async () => {
    const [v1Fact] = await search(`kind=fact&scopeType=application&scopeId=${p.commerceApp}`);
    expect(v1Fact).toBeDefined();
    const v1 = await item(v1Fact!.id);
    const version = (await alice.get(`/v1/interface-versions/${p.ordersV1}`, h).expect(200))
      .body as { contractDigest: string; evidenceIds: string[] };
    expect(v1).toMatchObject({
      kind: 'fact',
      title: 'Orders API 1.0.0 contract',
      authorType: 'human',
      authorId: ids.alice,
      origin: { type: 'interface_version', id: p.ordersV1 },
      evidenceIds: version.evidenceIds,
      provenance: {
        sourceType: 'api_spec',
        sourceUri: `/v1/interface-versions/${p.ordersV1}`,
        sourceRevision: version.contractDigest,
      },
      freshness: { status: 'current' },
    });
    expect(v1.body).toMatch(/GET \/orders/);

    const v2 = await ok(
      dave
        .at(native.publicUrl)
        .post(
          `/v1/interfaces/${p.ordersInterface}/versions`,
          { semanticVersion: '1.1.0', environments: ['staging'], contract: ordersWithPing() },
          h,
        ),
    );
    const facts = await search(
      `kind=fact&scopeType=application&scopeId=${p.commerceApp}&status=current`,
    );
    expect(facts).toHaveLength(1);
    const next = await item(facts[0]!.id);
    expect(next).toMatchObject({
      origin: { type: 'interface_version', id: v2 },
      authorId: await me(dave),
      supersedes: v1.id,
    });
    expect(next.body).toMatch(/GET \/ping \(ping\): Liveness/);
    expect(await item(v1.id)).toMatchObject({
      supersededBy: next.id,
      freshness: { status: 'superseded' },
    });
  });

  it('summarizes accepted work with its evidence, and records nothing without evidence', async () => {
    const t = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/tasks`,
            {
              title: 'Add order export',
              description: 'Export orders as CSV for finance.',
              acceptanceCriteria: ['CSV has a header row', 'Amounts keep two decimals'],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    const ev = await evidenceFor(t.id);
    await accept(await toReview(t.id));
    const hits = await search(`kind=summary&scopeType=project&scopeId=${p.commerceProject}`);
    expect(hits).toHaveLength(1);
    const summary = await item(hits[0]!.id);
    expect(summary).toMatchObject({
      title: 'Task accepted: Add order export',
      authorType: 'human',
      authorId: ids.alice,
      origin: { type: 'task', id: t.id },
      evidenceIds: [ev],
      provenance: { sourceType: 'task_completion', sourceUri: `/v1/tasks/${t.id}` },
    });
    expect(summary.body).toMatch(/Acceptance reason: verified/);
    expect(summary.body).toMatch(/- CSV has a header row/);
    expect(summary.body).toMatch(/ci_check from github:check-runs/);

    const bare = Task.parse(
      (
        await alice
          .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'No proof' }, h)
          .expect(201)
      ).body,
    );
    await accept(await toReview(bare.id));
    expect(await search(`kind=summary&scopeType=project&scopeId=${p.analyticsProject}`)).toEqual(
      [],
    );
  });

  it('keeps an oversized summary within the body limit, and records an independent ingestion failure without failing the acceptance', async () => {
    // ADR-0120: 3-byte characters, within the task limits; unbudgeted, the summary exceeded the
    // 51,200-byte body limit. Budgeted, it is shortened and still ingested.
    const huge = Task.parse(
      (
        await alice
          .post(
            `/v1/projects/${p.analyticsProject}/tasks`,
            {
              title: 'Huge write-up',
              description: '€'.repeat(10_000),
              acceptanceCriteria: Array.from({ length: 20 }, () => '€'.repeat(500)),
            },
            h,
          )
          .expect(201)
      ).body,
    );
    await evidenceFor(huge.id);
    expect((await accept(await toReview(huge.id))).state).toBe('accepted');
    const kept = await search(`kind=summary&scopeType=project&scopeId=${p.analyticsProject}`);
    expect(kept).toHaveLength(1);
    const body = (await item(kept[0]!.id)).body;
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(51_200);
    expect(body).toMatch(/Full detail: \/t\/.+\/task\/.+#receipt-h/);
    // Every criterion is still listed; the description was shortened, and says so.
    expect(body.match(/^- €+…?$/gm)).toHaveLength(20);
    expect(body).toMatch(/^€+…$/m);

    // An independent failure inside the savepoint (injected by a trigger on the test database).
    await db.su.query(`CREATE FUNCTION test_reject_summary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected ingestion failure' USING ERRCODE = 'P0001'; END $$`);
    await db.su.query(`CREATE TRIGGER test_reject_summary BEFORE INSERT ON knowledge_items
      FOR EACH ROW WHEN (NEW.title = 'Task accepted: Breaks on ingest')
      EXECUTE FUNCTION test_reject_summary()`);
    const t = Task.parse(
      (
        await alice
          .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Breaks on ingest' }, h)
          .expect(201)
      ).body,
    );
    await evidenceFor(t.id);
    try {
      const accepted = await accept(await toReview(t.id));
      expect(accepted.state).toBe('accepted');
    } finally {
      await db.su.query(`DROP TRIGGER test_reject_summary ON knowledge_items`);
      await db.su.query(`DROP FUNCTION test_reject_summary()`);
    }
    expect((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body.task.state).toBe('accepted');
    expect(
      (await search(`kind=summary&scopeType=project&scopeId=${p.analyticsProject}`)).map(
        (x) => x.id,
      ),
    ).toEqual([kept[0]!.id]);
    const f = (await failures()).find((x) => x.subjectId === t.id);
    expect(f).toMatchObject({
      subjectType: 'task',
      errorCode: 'P0001',
      actorId: ids.alice,
      companyId: p.company,
    });
    // Members and auditors see failures; the failure is audited.
    const viaCarol = KnowledgeIngestFailureList.parse(
      (
        await carol
          .get(`/v1/companies/${p.company}/knowledge/ingest-failures?limit=1`, h)
          .expect(200)
      ).body,
    );
    expect(viaCarol.items).toHaveLength(1);
    const audit = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'knowledge.ingest_failed' AND resource_id = $1`,
      [f!.id],
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('a webhook only flags the PR; a merged-PR refresh stales older knowledge, not newer', async () => {
    delete process.env.SHARED_SECRET_REFS;
    const ref = (name: string) => `env:${tenantSecretPrefix(p.tenant)}${name}`;
    setSecretVars.push(ref('GH_TOKEN').slice(4), ref('WEBHOOK').slice(4));
    process.env[ref('GH_TOKEN').slice(4)] = 'test-only-token';
    process.env[ref('WEBHOOK').slice(4)] = webhookSecret;
    const conn = await ok(
      alice.post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref('GH_TOKEN'), webhookSecretRef: ref('WEBHOOK') },
        h,
      ),
    );
    const repo = await ok(
      alice.post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      ),
    );
    // Arrange: an active connection bound to the repository, and a PR a run opened (superuser).
    await db.su.query(
      `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
      [conn],
    );
    await db.su.query(`UPDATE repositories SET connection_id = $2 WHERE id = $1`, [repo, conn]);
    const task = await ok(
      alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Ship export' }, h),
    );
    const agent = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'pr-agent','A','E','x',$3,ARRAY['ollama:qwen3:4b'],$4) RETURNING id`,
      [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    );
    const run = await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'ollama', 'qwen3:4b', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    );
    const pr = (
      await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,7,'https://github.com/acme/orders/pull/7','export',$6,'main',$7,'open',now() - interval '3 hours') RETURNING id`,
        [p.tenant, p.company, repo, task, run.rows[0]!.id, prHead, 'f'.repeat(40)],
      )
    ).rows[0]!.id;

    const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
    const record = (title: string, sourceUri: string, sourceRevision: string | null, at?: string) =>
      ok(
        alice.post(
          `/v1/companies/${p.company}/knowledge`,
          {
            kind: 'fact',
            title,
            body: title,
            sourceType: 'repository',
            sourceUri,
            sourceRevision,
            ...(at ? { capturedAt: at } : {}),
          },
          h,
        ),
      );
    const base = 'https://github.com/acme/orders';
    const k = {
      old: await record('Old readme', `${base}/blob/main/README.md`, 'a'.repeat(40), hoursAgo(2)),
      // Squash merge: the PR head is not on the default branch, so it is outdated too.
      atPrHead: await record('Branch notes', base, prHead, hoursAgo(2)),
      unpinned: await record('Unpinned notes', base, null, hoursAgo(2)),
      atHead: await record('Head notes', base, defaultHead.slice(0, 7), hoursAgo(2)),
      newer: await record('Newer notes', base, 'a'.repeat(40)),
      otherRepo: await record(
        'UI notes',
        'https://github.com/acme/orders-ui',
        'b'.repeat(40),
        hoursAgo(2),
      ),
    };
    const statuses = async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(k).map(async ([name, id]) => [name, (await item(id)).freshness.status]),
        ),
      );
    const allCurrent = Object.fromEntries(Object.keys(k).map((n) => [n, 'current']));

    // A signed webhook delivery flags the PR for refresh and changes no knowledge.
    const body = Buffer.from(
      JSON.stringify({ action: 'closed', number: 7, repository: { full_name: 'acme/orders' } }),
    );
    await request(api.server)
      .post(`/webhooks/github/${conn}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', `d-${randomUUID()}`)
      .set('X-Hub-Signature-256', signGitHubPayload(body, webhookSecret))
      .send(body.toString('utf8'))
      .expect(202);
    expect(
      (await db.su.query(`SELECT needs_refresh FROM pull_requests WHERE id = $1`, [pr])).rows[0]
        .needs_refresh,
    ).toBe(true);
    expect(await statuses()).toEqual(allCurrent);

    // The refresh reads the merged PR and the default branch head through the real adapter.
    github.calls.length = 0;
    const refreshed = (
      await alice.at(native.publicUrl).post(`/v1/pull-requests/${pr}/refresh`, {}, h).expect(200)
    ).body as { state: string; needsRefresh: boolean };
    expect(refreshed).toMatchObject({ state: 'merged', needsRefresh: false });
    expect(github.calls).toEqual(
      expect.arrayContaining([
        'GET /repos/acme/orders/pulls/7',
        'GET /repos/acme/orders',
        'GET /repos/acme/orders/git/ref/heads/main',
      ]),
    );
    expect(await statuses()).toEqual({
      ...allCurrent,
      old: 'stale',
      atPrHead: 'stale',
      unpinned: 'stale',
    });
    // Stale items stay in default search; the marking is audited with the guard it used.
    expect((await search('q=readme')).find((x) => x.id === k.old)?.freshness.status).toBe('stale');
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'knowledge.marked_stale' AND resource_id = $1`,
      [repo],
    );
    expect(audit.rows[0].event_metadata).toMatchObject({
      defaultHead,
      capturedBefore: github.mergedAt,
      count: 3,
    });

    // Refreshing the old PR again later never stales knowledge captured after its merge.
    const later = await record('Later notes', base, 'a'.repeat(40));
    await alice.at(native.publicUrl).post(`/v1/pull-requests/${pr}/refresh`, {}, h).expect(200);
    expect((await item(later)).freshness.status).toBe('current');
    expect((await item(k.newer)).freshness.status).toBe('current');
  });
});

describe('tenant isolation of the new routes', () => {
  it('another tenant gets 404 on graphs, lineage and ingest failures', async () => {
    const cases: [string, string, unknown?][] = [
      ['get', `/v1/assets/application/${p.analyticsApp}/graph`],
      ['get', `/v1/assets/data_asset/${ids.facts}/graph?direction=up`],
      ['get', `/v1/assets/interface/${p.ordersInterface}/graph`],
      ['get', `/v1/companies/${p.company}/knowledge/ingest-failures`],
      [
        'post',
        `/v1/companies/${p.company}/asset-relations`,
        {
          fromType: 'data_asset',
          fromId: ids.facts,
          relation: 'derives_from',
          toType: 'data_asset',
          toId: ids.ordersTable,
        },
      ],
      [
        'post',
        `/v1/companies/${bp.company}/asset-relations`,
        {
          fromType: 'data_asset',
          fromId: ids.bobAsset,
          relation: 'derives_from',
          toType: 'data_asset',
          toId: ids.facts,
        },
      ],
    ];
    for (const [method, path, body] of cases) {
      const r = method === 'get' ? await bob.get(path, bh) : await bob.post(path, body, bh);
      expect([path, r.status]).toEqual([path, 404]);
      // With the other tenant's header and no membership there, nothing is disclosed.
      const r2 = method === 'get' ? await bob.get(path, h) : await bob.post(path, body, h);
      expect([path, r2.status]).toEqual([path, 404]);
    }
    // Bob's own graph does not reach into Alice's tenant.
    const own = AssetGraph.parse(
      (
        await bob
          .get(`/v1/assets/application/${bp.commerceApp}/graph?depth=4&direction=up`, bh)
          .expect(200)
      ).body,
    );
    const alpha = new Set(Object.values(ids).concat(Object.values(p)));
    expect(own.nodes.some((n) => alpha.has(n.id))).toBe(false);
  });
});
