import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Kysely } from 'kysely';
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
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../../apps/api/src/tokens.js';
import { KnowledgeIngestService } from '../../apps/api/src/knowledge/knowledge-ingest.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * KNW-004/005/007/010, LIF-011: catalog-derived and declared asset relations with a cycle-safe
 * graph, indirect consumers in change proposals, automatic knowledge from accepted work and
 * published contracts, supersede and stale invalidation, recorded ingestion failures, and
 * tenant isolation of every new route.
 */
let db: TestDatabase;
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

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const ok = async (r: Promise<{ status: number; body: { id: string } }>, status = 201) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id;
};
const graph = async (type: string, id: string, q = '') =>
  AssetGraph.parse((await alice.get(`/v1/assets/${type}/${id}/graph${q}`, h).expect(200)).body);
const search = async (q: string) =>
  KnowledgeSearchResult.parse(
    (await alice.get(`/v1/companies/${p.company}/knowledge/search?${q}`, h).expect(200)).body,
  ).items;
const item = async (id: string) =>
  KnowledgeItem.parse((await alice.get(`/v1/knowledge/${id}`, h).expect(200)).body);
const failures = async () =>
  KnowledgeIngestFailureList.parse(
    (await alice.get(`/v1/companies/${p.company}/knowledge/ingest-failures`, h).expect(200)).body,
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
const accept = async (t: { id: string; version: number }) =>
  TaskTransitionResult.parse(
    (
      await alice
        .post(
          `/v1/tasks/${t.id}/transitions`,
          { to: 'accepted', reason: 'verified' },
          ifm(t.version),
        )
        .expect(200)
    ).body,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'ingest-tenant');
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
    alice.post(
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
  await api.close();
  await db.drop();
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
    const first = await dave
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
    expect(replay.body.id).toBe(r.id);
    await dave.post(`/v1/companies/${p.company}/asset-relations`, body, h).expect(409);
    // Only lineage can be declared; catalog relations are implied by records.
    await dave
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, relation: 'consumes' }, h)
      .expect(400);
    await dave
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, fromType: 'application', fromId: p.analyticsApp },
        h,
      )
      .expect(400);
    await dave
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.facts },
        h,
      )
      .expect(400);
    await dave
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, extra: true }, h)
      .expect(400);
    // An asset of another tenant, a missing asset and foreign evidence are not found.
    await dave
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.bobAsset },
        h,
      )
      .expect(404);
    await dave
      .post(`/v1/companies/${p.company}/asset-relations`, { ...body, toId: randomUUID() }, h)
      .expect(404);
    await dave
      .post(
        `/v1/companies/${p.company}/asset-relations`,
        { ...body, toType: 'data_asset', toId: ids.ordersTable, evidenceId: randomUUID() },
        h,
      )
      .expect(404);
    // Auditors read the graph but cannot declare.
    await carol.post(`/v1/companies/${p.company}/asset-relations`, body, h).expect(403);
    await carol.get(`/v1/assets/data_asset/${ids.facts}/graph`, h).expect(200);
    const audit = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'asset_relation.declared' AND resource_id = $1`,
      [r.id],
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('traverses a lineage cycle without looping and bounds depth', async () => {
    const declare = (from: string, to: string) =>
      alice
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
      dave.post(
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

  it('records an ingestion failure without failing the acceptance', async () => {
    // 3-byte characters: within the task limits, but the summary exceeds the 50 KB body limit.
    const t = Task.parse(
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
    await evidenceFor(t.id);
    const accepted = await accept(await toReview(t.id));
    expect(accepted.state).toBe('accepted');
    expect((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body.task.state).toBe('accepted');
    expect(await search(`kind=summary&scopeType=project&scopeId=${p.analyticsProject}`)).toEqual(
      [],
    );
    const f = (await failures()).find((x) => x.subjectId === t.id);
    expect(f).toMatchObject({
      subjectType: 'task',
      errorCode: '23514',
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

  it('marks repository-sourced knowledge stale when a refresh observes another head', async () => {
    const repo = await ok(
      alice.post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      ),
    );
    const head = 'c'.repeat(40);
    const record = async (title: string, sourceUri: string, sourceRevision: string) =>
      ok(
        alice.post(
          `/v1/companies/${p.company}/knowledge`,
          { kind: 'fact', title, body: title, sourceType: 'repository', sourceUri, sourceRevision },
          h,
        ),
      );
    const old = await record(
      'Old readme',
      'https://github.com/acme/orders/blob/main/README.md',
      'a'.repeat(40),
    );
    const fresh = await record('Fresh readme', 'https://github.com/acme/orders', 'c'.repeat(7));
    const otherRepo = await record(
      'Other repo',
      'https://github.com/acme/orders-ui',
      'b'.repeat(40),
    );
    const ingest = api.app.get(KnowledgeIngestService);
    const kdb = api.app.get<Kysely<Schema>>(DB);
    const marked = await withTenantTx(kdb, { tenantId: p.tenant, userId: ids.alice }, (trx) =>
      ingest.markRepositoryStale(
        trx,
        { scope: { tenantId: p.tenant, userId: ids.alice }, correlationId: randomUUID() },
        repo,
        head,
        { type: 'pull_request', id: randomUUID() },
      ),
    );
    expect(marked).toEqual([old]);
    expect((await item(old)).freshness.status).toBe('stale');
    expect((await item(fresh)).freshness.status).toBe('current');
    expect((await item(otherRepo)).freshness.status).toBe('current');
    // Stale items stay searchable by default (current and stale) and are audited.
    expect((await search('q=readme')).find((x) => x.id === old)?.freshness.status).toBe('stale');
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'knowledge.marked_stale' AND resource_id = $1`,
      [repo],
    );
    expect(audit.rows[0].event_metadata).toMatchObject({ observedHead: head, count: 1 });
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
