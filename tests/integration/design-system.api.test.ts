import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DesignBriefDetail,
  DesignImplReview,
  DesignSystemDetail,
  MemberList,
  ProjectDesignSystem,
} from '@aicos/contracts';
import { closeReferenceRenderer } from '../support/reference-servers.js';
import { decodeScreenshot } from '../../packages/backend-native/index.js';
import { startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * DES-002 design roles, DES-005 design systems (versioned tokens injected into renders, reuse
 * across projects), DES-006/008 implemented-UI review: pixel deviation and new accessibility
 * findings against the approved concept, re-review by a creative director, acceptance gate.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let systems: ApiClient;
let designer: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // member → creative director
let dave: ApiClient; // member → product designer
let bob: ApiClient; // another tenant
let tenant: string;
let p: Portfolio;
let h: Record<string, string>;
let bobH: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });

const BRAND = '#0b5f5a';
const page = (title: string, body = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title><style>body{margin:0;font-family:var(--font-body);color:#111;background:#fff}main{padding:16px;background:var(--color-brand-primary);color:#fff;min-height:600px}</style></head><body><main><h1>${title}</h1><p>Weekly order totals for analysts.</p>${body}</main></body></html>`;
const tokens = {
  color: { $type: 'color', brand: { primary: { $value: BRAND } } },
  space: {
    md: { $type: 'dimension', $value: '16px' },
    lg: { $type: 'dimension', $value: { value: 1.5, unit: 'rem' } },
  },
  font: {
    body: { $type: 'fontFamily', $value: ['Inter', 'sans-serif'] },
    strong: { $type: 'fontWeight', $value: 600 },
  },
  motion: { quick: { $type: 'duration', $value: '200ms' } },
};
const userId = async (name: string) =>
  (await db.su.query<{ id: string }>(`SELECT id FROM users WHERE display_name = $1`, [name]))
    .rows[0]!.id;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  native = await startNative(db.runtimeUrl);
  systems = client(native.publicUrl, 'alice@alpha.test');
  designer = client(native.publicUrl, 'dave@alpha.test');
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'design-sys');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  await carol.get('/v1/me').expect(200);
  await dave.get('/v1/me').expect(200);
  for (const name of ['Carol Alpha', 'Dave Alpha'])
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE display_name = $2`,
      [tenant, name],
    );
  ids.alice = await userId('Alice Alpha');
  ids.carol = await userId('Carol Alpha');
  ids.dave = await userId('Dave Alpha');
  const beta = await createTenant(bob, 'design-sys-beta');
  bobH = { 'X-Tenant-Id': beta };
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await closeReferenceRenderer();
  await api.close();
  await db.drop();
});

const roles = (who: ApiClient, user: string, r: string[], status = 200) =>
  who.put(`/v1/tenants/${tenant}/members/${user}/design-roles`, { roles: r }, h).expect(status);

describe('design roles (DES-002)', () => {
  it('only owners and admins assign design roles; assignments are listed and audited', async () => {
    await roles(carol, ids.carol, ['creative_director'], 403);
    await roles(alice, randomUUID(), ['product_designer'], 404);
    await roles(alice, ids.carol, ['creative_director', 'creative_director'], 400);
    await roles(alice, ids.carol, ['art_director'], 400);
    const c = await roles(alice, ids.carol, ['creative_director']);
    expect(c.body).toMatchObject({ userId: ids.carol, designRoles: ['creative_director'] });
    await roles(alice, ids.dave, ['product_designer', 'creative_director']);
    await roles(alice, ids.dave, ['product_designer']);
    await roles(alice, ids.alice, ['product_designer']);
    const list = MemberList.parse(
      (await dave.get(`/v1/tenants/${tenant}/members`, h).expect(200)).body,
    );
    expect(Object.fromEntries(list.items.map((m) => [m.userId, m.designRoles]))).toMatchObject({
      [ids.alice]: ['product_designer'],
      [ids.carol]: ['creative_director'],
      [ids.dave]: ['product_designer'],
    });
    const audit = await db.su.query<{ metadata: { added: string[]; removed: string[] } }>(
      `SELECT event_metadata AS metadata FROM audit_events WHERE action = 'member.design_roles_changed' AND resource_id = $1 ORDER BY created_at`,
      [ids.dave],
    );
    expect(audit.rows.map((r) => r.metadata)).toMatchObject([
      { added: ['product_designer', 'creative_director'], removed: [] },
      { added: [], removed: ['creative_director'] },
    ]);
    // Another tenant's member is not a member here.
    const bobId = await userId('Bob Beta');
    await roles(alice, bobId, ['product_designer'], 404);
  });

  it('AI employees carry a design role', async () => {
    const a = await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'designer',
          name: 'Dana',
          roleTitle: 'Product designer',
          instructions: 'Propose two distinct directions.',
          modelRoute: 'test:scripted',
          designRole: 'product_designer',
        },
        h,
      )
      .expect(201);
    expect(a.body.designRole).toBe('product_designer');
    const u = await alice
      .patch(`/v1/agents/${a.body.id}`, { designRole: 'creative_director' }, ifm(a.body.version))
      .expect(200);
    expect(u.body.designRole).toBe('creative_director');
    await alice
      .patch(`/v1/agents/${a.body.id}`, { designRole: 'art_director' }, ifm(u.body.version))
      .expect(400);
    const plain = await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'plain-coder',
          name: 'Cody',
          roleTitle: 'Engineer',
          instructions: 'Write code.',
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201);
    expect(plain.body.designRole).toBe('none');
  });
});

describe('design systems (DES-005)', () => {
  it('publishes immutable, validated, content-addressed versions', async () => {
    ids.system = (
      await systems
        .post(
          `/v1/companies/${p.company}/design-systems`,
          { name: 'Acme UI' },
          { ...h, 'Idempotency-Key': 'create-acme-design' },
        )
        .expect(201)
    ).body.id;
    const replayCreate = await alice
      .post(
        `/v1/companies/${p.company}/design-systems`,
        { name: ' Acme UI ' },
        { ...h, 'Idempotency-Key': 'create-acme-design' },
      )
      .expect(201);
    expect(replayCreate.body.id).toBe(ids.system);
    await systems
      .post(`/v1/companies/${p.company}/design-systems`, { name: 'Acme UI' }, h)
      .expect(409);
    const v = await systems
      .post(
        `/v1/design-systems/${ids.system}/versions`,
        {
          version: '1.0.0',
          tokens,
          components: [{ name: 'Button', html: '<button>Go</button>', css: 'button{padding:8px}' }],
        },
        { ...h, 'Idempotency-Key': 'publish-acme-1.0.0' },
      )
      .expect(201);
    expect(v.body).toMatchObject({ version: '1.0.0', publishedBy: ids.alice, adoptedBy: [] });
    // Recorded from the previous implementation for this token tree and component.
    expect(v.body.digest).toBe(
      'sha256:4c32059da38a25975169eed72c1d235d00d0bb32faf5adfc3b720410ac102395',
    );
    expect(v.body.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    ids.v1 = v.body.id;
    // Replay answers from the record; a re-publish of the same version is refused.
    const replay = await alice
      .post(
        `/v1/design-systems/${ids.system}/versions`,
        {
          version: '1.0.0',
          tokens,
          components: [{ name: 'Button', html: '<button>Go</button>', css: 'button{padding:8px}' }],
        },
        { ...h, 'Idempotency-Key': 'publish-acme-1.0.0' },
      )
      .expect(201);
    expect(replay.body.id).toBe(ids.v1);
    await alice
      .post(`/v1/design-systems/${ids.system}/versions`, { version: '1.0.0', tokens }, h)
      .expect(409);
    ids.v2 = (
      await systems
        .post(
          `/v1/design-systems/${ids.system}/versions`,
          {
            version: '1.10.0',
            tokens: {
              color: { brand: { primary: { $type: 'color', $value: 'rgb(11, 95, 90)' } } },
            },
          },
          h,
        )
        .expect(201)
    ).body.id;
    const list = (await carol.get(`/v1/companies/${p.company}/design-systems`, h).expect(200)).body;
    expect(
      (await systems.get(`/v1/companies/${p.company}/design-systems`, h).expect(200)).body,
    ).toEqual(list);
    expect(list.items).toEqual([
      expect.objectContaining({ id: ids.system, latestVersion: '1.10.0' }),
    ]);
  });

  it.each([
    [
      'a value that closes the declaration',
      { c: { $type: 'color', $value: 'red;}body{display:none' } },
    ],
    ['a named colour', { c: { $type: 'color', $value: 'red' } }],
    [
      'a dimension with a trailing statement',
      { d: { $type: 'dimension', $value: '16px;color:red' } },
    ],
    ['a dimension without unit', { d: { $type: 'dimension', $value: '16' } }],
    ['a quoted font family', { f: { $type: 'fontFamily', $value: '"Inter"' } }],
    ['a font family with a brace', { f: { $type: 'fontFamily', $value: ['Inter}'] } }],
    ['a font weight out of range', { w: { $type: 'fontWeight', $value: 950 } }],
    ['a font weight as text', { w: { $type: 'fontWeight', $value: 'bold' } }],
    ['a negative duration', { t: { $type: 'duration', $value: '-1s' } }],
    ['an alias', { c: { $type: 'color', $value: '{color.brand.primary}' } }],
    ['an unsupported type', { s: { $type: 'shadow', $value: '0 0 1px #000' } }],
    ['a token without type', { c: { $value: '#fff' } }],
    ['a bad group name', { 'bad name': { $type: 'color', $value: '#fff' } }],
    ['a url() value', { c: { $type: 'color', $value: 'url(https://x.test/a.png)' } }],
    ['an empty tree', {}],
  ])('refuses %s (400)', async (_what, bad) => {
    const url = `/v1/design-systems/${ids.system}/versions`;
    const input = { version: '9.9.9', tokens: bad };
    const [r, original] = await Promise.all([
      systems.post(url, input, h).expect(400),
      alice.post(url, input, h).expect(400),
    ]);
    expect(r.body.code).toBe('validation_failed');
    expect(r.body.errors).toEqual(original.body.errors);
  });

  it('projects adopt a version with If-Match; reuse across projects is shown', async () => {
    const before = ProjectDesignSystem.parse(
      (await designer.get(`/v1/projects/${p.analyticsProject}/design-system`, h).expect(200)).body,
    );
    expect(before).toMatchObject({ configured: false, version: 0 });
    const url = `/v1/projects/${p.analyticsProject}/design-system`;
    await designer.put(url, { designSystemVersionId: ids.v2 }, h).expect(428);
    await designer.put(url, { designSystemVersionId: ids.v2 }, ifm(1)).expect(412);
    const a = await designer.put(url, { designSystemVersionId: ids.v2 }, ifm(0)).expect(200);
    expect(a.body).toMatchObject({ configured: true, semver: '1.10.0', version: 1 });
    await designer.put(url, { designSystemVersionId: ids.v1 }, ifm(0)).expect(412);
    const b = await designer.put(url, { designSystemVersionId: ids.v1 }, ifm(1)).expect(200);
    expect(b.body).toMatchObject({ semver: '1.0.0', version: 2, designSystemId: ids.system });
    await systems
      .put(
        `/v1/projects/${p.commerceProject}/design-system`,
        { designSystemVersionId: ids.v1 },
        ifm(0),
      )
      .expect(200);
    const d = DesignSystemDetail.parse(
      (await carol.get(`/v1/design-systems/${ids.system}`, h).expect(200)).body,
    );
    const mirror = await systems.get(`/v1/design-systems/${ids.system}`, h).expect(200);
    expect(mirror.body).toEqual(d);
    const original = await carol.get(`/v1/design-systems/${ids.system}`, h).expect(200);
    expect(mirror.headers.etag).toBe(original.headers.etag);
    expect((await designer.get(url, h).expect(200)).headers.etag).toBe('"2"');
    expect(d.versions.map((v) => v.version)).toEqual(['1.10.0', '1.0.0']);
    expect(d.versions[1]!.adoptedBy.map((x) => x.projectName)).toEqual(['Analytics', 'Commerce']);
    expect(d.versions[0]!.adoptedBy).toEqual([]);
    // Another company's version is not adoptable here.
    const other = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' }, h)
        .expect(201)
    ).body.id;
    const os = (
      await systems
        .post(`/v1/companies/${other}/design-systems`, { name: 'Globex UI' }, h)
        .expect(201)
    ).body.id;
    const ov = (
      await alice
        .post(`/v1/design-systems/${os}/versions`, { version: '1.0.0', tokens }, h)
        .expect(201)
    ).body.id;
    await systems.put(url, { designSystemVersionId: ov }, ifm(2)).expect(404);
  });
});

describe('design approval with roles, tokens in renders (DES-002, DES-005)', () => {
  it('needs a designer to submit, and a creative director or owner/admin who is not an author to approve', async () => {
    const brief = await systems
      .post(
        `/v1/projects/${p.analyticsProject}/design-briefs`,
        {
          title: 'Order insights',
          problem: 'Analysts cannot see weekly order trends.',
          audience: 'Analysts',
          journeys: ['Open insights'],
          acceptanceCriteria: ['Shows weekly totals'],
          deviationThreshold: 0.15,
        },
        h,
      )
      .expect(201);
    expect(brief.body).toMatchObject({ designSystemVersionId: ids.v1, deviationThreshold: 0.15 });
    ids.brief = brief.body.id;
    await systems
      .post(
        `/v1/projects/${p.analyticsProject}/design-briefs`,
        {
          ...{
            title: 'x',
            problem: 'x',
            audience: 'x',
            journeys: ['x'],
            acceptanceCriteria: ['x'],
          },
          deviationThreshold: 1.5,
        },
        h,
      )
      .expect(400);
    const submit = async (who: ApiClient, title: string, status = 201) =>
      (
        await who
          .post(
            `/v1/design-briefs/${ids.brief}/concepts`,
            { title, rationale: `${title} direction`, html: page(title) },
            h,
          )
          .expect(status)
      ).body;
    // carol is a creative director: she may author too; a member without a design role may not.
    await roles(alice, ids.alice, []);
    expect((await submit(systems, 'Nope', 403)).detail).toMatch(
      /product designer or creative director/,
    );
    await roles(alice, ids.alice, ['product_designer']);
    const ledger = await submit(designer, 'Ledger');
    const board = await submit(alice, 'Board');
    expect(
      ledger.renders.map((r: { designSystemVersionId: string }) => r.designSystemVersionId),
    ).toEqual([ids.v1, ids.v1]);
    // The token is visible in the render: the main area is painted with --color-brand-primary.
    const shot = await alice
      .get(`/v1/artifacts/${ledger.renders[0].screenshotArtifactId}`, h)
      .expect(200);
    const png = decodeScreenshot(shot.body as Buffer);
    expect([...png.rgba.subarray(0, 3)]).toEqual([0x0b, 0x5f, 0x5a]);
    ids.ledger = ledger.id;
    ids.board = board.id;

    const review = (who: ApiClient, conceptId: string, version = 1) =>
      who.post(
        `/v1/design-briefs/${ids.brief}/reviews`,
        { conceptId, decision: 'approved', notes: 'ok' },
        ifm(version),
      );
    // dave: product designer only (not his concept) → role refused.
    expect((await review(dave, ids.board).expect(403)).body.detail).toMatch(/creative director/);
    // alice: owner, but she wrote the brief.
    expect((await review(alice, ids.ledger).expect(403)).body.detail).toMatch(/brief you wrote/);
    // carol: creative director, not an author.
    await review(carol, ids.ledger).expect(201);
    const d = DesignBriefDetail.parse(
      (await carol.get(`/v1/design-briefs/${ids.brief}`, h).expect(200)).body,
    );
    expect(d.brief).toMatchObject({ status: 'approved', approvedConceptId: ids.ledger });
    expect(d.implReviews).toEqual([]);
  });
});

describe('implemented-UI review (DES-006, DES-008)', () => {
  beforeAll(async () => {
    ids.task = (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title: 'Build order insights', designBriefId: ids.brief },
          h,
        )
        .expect(201)
    ).body.id;
    const repo = await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, verification_status, observed_at, created_by)
       SELECT tenant_id, company_id, id, 'github', 'acme', 'insights', 'github', 'https://github.com/acme/insights', 'verified', now(), gen_random_uuid() FROM applications WHERE id = $1 RETURNING id`,
      [p.analyticsApp],
    );
    const agent = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'impl-agent','Imp','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    );
    const run = await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    );
    ids.repo = repo.rows[0]!.id;
    ids.run = run.rows[0]!.id;
    ids.pr = (
      await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,3,'https://github.com/acme/insights/pull/3','insights',$6,'main',$6,'open',now()) RETURNING id`,
        [tenant, p.company, repo.rows[0]!.id, ids.task, run.rows[0]!.id, 'c'.repeat(40)],
      )
    ).rows[0]!.id;
    // A pull request of a task that does not implement the brief.
    const other = (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Unrelated' }, h)
        .expect(201)
    ).body.id;
    ids.otherPr = (
      await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,4,'https://github.com/acme/insights/pull/4','other',$6,'main',$6,'open',now()) RETURNING id`,
        [tenant, p.company, repo.rows[0]!.id, other, run.rows[0]!.id, 'd'.repeat(40)],
      )
    ).rows[0]!.id;
    for (const s of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [ids.task, s]);
  });

  const implReview = async (who: ApiClient, html: string, pullRequestId = ids.pr, status = 201) =>
    (
      await who
        .post(`/v1/design-briefs/${ids.brief}/implementation-reviews`, { pullRequestId, html }, h)
        .expect(status)
    ).body;
  const reviewClient = (who: ApiClient) =>
    who === carol
      ? client(native.publicUrl, 'carol@alpha.test')
      : who === dave
        ? designer
        : systems;
  const accept = async (status: number) => {
    const t = (await alice.get(`/v1/tasks/${ids.task}`, h).expect(200)).body as {
      task: { version: number };
    };
    // Dave reviews: alice created the task, and with others here may not accept it (ADR-0061).
    return dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${ids.task}/transitions`,
        { to: 'accepted', reason: 'done' },
        ifm(t.task.version),
      )
      .expect(status);
  };

  it('identical HTML deviates 0 and passes; the review links concept → PR → renders', async () => {
    const route = `/v1/design-briefs/${ids.brief}/implementation-reviews`;
    const input = { pullRequestId: ids.pr, html: page('Ledger') };
    const headers = { ...h, 'Idempotency-Key': 'compare-ledger-once' };
    const [created, replay] = await Promise.all([
      designer.post(route, input, headers).expect(201),
      dave.post(route, input, headers).expect(201),
    ]);
    expect(created.body).toEqual(replay.body);
    expect(created.headers.etag).toBe(replay.headers.etag);
    const r = DesignImplReview.parse(created.body);
    expect(r).toMatchObject({
      status: 'passed',
      deviationScore: 0,
      threshold: 0.15,
      newBlockingA11y: 0,
      conceptId: ids.ledger,
      pullRequestId: ids.pr,
      designSystemVersionId: ids.v1,
      requestedBy: ids.dave,
    });
    const url = `/v1/design-implementation-reviews/${r.id}`;
    const [original, result] = await Promise.all([
      carol.get(url, h).expect(200),
      reviewClient(carol).get(url, h).expect(200),
    ]);
    expect(result.text).toBe(original.text);
    expect(result.headers.etag).toBe(original.headers.etag);
    expect(r.renders.map((x) => [x.viewport, x.deviation])).toEqual([
      ['desktop', 0],
      ['narrow', 0],
    ]);
    const d = DesignBriefDetail.parse(
      (await carol.get(`/v1/design-briefs/${ids.brief}`, h).expect(200)).body,
    );
    const concept = d.concepts.find((c) => c.id === ids.ledger)!;
    expect(r.renders[0]!.conceptScreenshotArtifactId).toBe(
      concept.renders[0]!.screenshotArtifactId,
    );
    expect(d.implReviews.map((x) => x.id)).toEqual([r.id]);
    expect((await systems.get(`/v1/design-briefs/${ids.brief}`, h).expect(200)).body).toEqual(d);
    // Stored screenshot and HTML are real artifacts.
    await carol.get(`/v1/artifacts/${r.renders[0]!.screenshotArtifactId}`, h).expect(200);
    await carol.get(`/v1/artifacts/${r.htmlArtifactId}`, h).expect(200);
  });

  it('retains a failed comparison and replays it after the renderer recovers', async () => {
    const unavailable = await startNative(db.runtimeUrl, {
      AICOS_PLAYWRIGHT_DRIVER: '/nonexistent-aicos-test/cli.js',
    });
    const route = `/v1/design-briefs/${ids.brief}/implementation-reviews`;
    const headers = { ...h, 'Idempotency-Key': 'failed-comparison-retry' };
    const input = { pullRequestId: ids.pr, html: page('Ledger') };
    try {
      const unavailableDesigner = client(unavailable.publicUrl, 'dave@alpha.test');
      const result = await unavailableDesigner.post(route, input, headers).expect(201);
      expect(result.body).toMatchObject({
        status: 'render_failed',
        deviationScore: null,
        newBlockingA11y: null,
        renders: [],
      });
      expect(result.body.failureReason).toMatch(
        /^The implemented page could not be rendered and compared:/,
      );
      const replay = await designer.post(route, input, headers).expect(201);
      expect(replay.body).toEqual(result.body);
    } finally {
      await stopNative(unavailable.child);
    }
  });

  it('refuses a pull request of a task that does not implement the brief', async () => {
    await implReview(designer, page('Ledger'), ids.otherPr, 409);
    await implReview(designer, page('Ledger'), randomUUID(), 404);
  });

  it('a deviation over the threshold blocks acceptance until a creative director approves it', async () => {
    const plain = `<!doctype html><html lang="en"><head><title>Plain</title></head><body><main><h1>Plain</h1><p>Totals.</p></main></body></html>`;
    const r = DesignImplReview.parse(await implReview(designer, plain));
    expect(r.status).toBe('re_review_required');
    expect(r.deviationScore!).toBeGreaterThan(0.15);
    const blocked = await accept(409);
    expect(blocked.body.detail).toMatch(/pull request #3 awaits design re-review/);

    const decide = (who: ApiClient, v: number | null, decision = 'approved') =>
      reviewClient(who).post(
        `/v1/design-implementation-reviews/${r.id}/decision`,
        { decision, notes: 'The plain layout is an intended simplification.' },
        v === null ? h : ifm(v),
      );
    await decide(carol, null).expect(428);
    await decide(carol, 2).expect(412);
    expect((await decide(dave, 1).expect(403)).body.detail).toMatch(/requested this/);
    // Without the creative director role carol is an ordinary member and may not decide.
    await roles(alice, ids.carol, []);
    expect((await decide(carol, 1).expect(403)).body.detail).toMatch(/creative director/);
    await roles(alice, ids.carol, ['creative_director']);
    const ok = DesignImplReview.parse((await decide(carol, 1).expect(200)).body);
    expect(ok).toMatchObject({ status: 'deviation_approved', decidedBy: ids.carol, version: 2 });
    await decide(carol, 2).expect(409);
    const audit = await db.su.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY created_at`,
      [r.id],
    );
    expect(audit.rows.map((x) => x.action)).toEqual([
      'design_impl_review.re_review_required',
      'design_impl_review.deviation_approved',
    ]);
  });

  it('a new critical/serious accessibility finding needs re-review; a rejection keeps blocking', async () => {
    const r = DesignImplReview.parse(
      await implReview(
        designer,
        page('Ledger', '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><input type="text">'),
      ),
    );
    expect(r.status).toBe('re_review_required');
    expect(r.newBlockingA11y).toBeGreaterThan(0);
    expect(r.renders[0]!.newBlocking).toEqual(expect.arrayContaining(['image-alt']));
    const rej = await carol
      .post(
        `/v1/design-implementation-reviews/${r.id}/decision`,
        { decision: 'rejected', notes: 'Inputs need labels and images need alt text.' },
        ifm(1),
      )
      .expect(200);
    expect(rej.body.status).toBe('deviation_rejected');
    expect((await accept(409)).body.detail).toMatch(/was rejected/);
    // Same head, different HTML: refused (the rejection stands until the pull request moves on).
    const same = await implReview(designer, page('Ledger'), ids.pr, 409);
    expect(same.detail).toMatch(/at this pull request head \(ccccccc\) was rejected/);
    // The task can still not be accepted, also not by a direct database write (trigger).
    await db.su.query(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [ids.task]).then(
      () => expect.unreachable('the database must refuse'),
      (e: { code?: string }) => expect(e.code).toBe('23514'),
    );
    // A pushed fix moves the head: the review of the new head passes and acceptance proceeds.
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [
      ids.pr,
      'e'.repeat(40),
    ]);
    const fixed = await implReview(dave, page('Ledger'));
    expect(fixed).toMatchObject({ status: 'passed', headSha: 'e'.repeat(40) });
    await accept(200);
  });

  it('isolates design systems and implementation reviews by tenant (404)', async () => {
    const review = (await carol.get(`/v1/design-briefs/${ids.brief}`, h).expect(200)).body
      .implReviews[0].id;
    const cases: [string, string, unknown?][] = [
      ['get', `/v1/design-systems/${ids.system}`],
      ['post', `/v1/design-systems/${ids.system}/versions`, { version: '5.0.0', tokens }],
      ['get', `/v1/projects/${p.analyticsProject}/design-system`],
      [
        'post',
        `/v1/design-briefs/${ids.brief}/implementation-reviews`,
        { pullRequestId: ids.pr, html: page('x') },
      ],
      ['get', `/v1/design-implementation-reviews/${review}`],
      ['get', `/v1/companies/${p.company}/design-systems`],
    ];
    for (const [m, url, body] of cases) {
      const reader = client(native.publicUrl, 'bob@beta.test');
      const r = m === 'get' ? await reader.get(url, bobH) : await reader.post(url, body, bobH);
      expect([url, r.status]).toEqual([url, 404]);
    }
    await bob
      .put(
        `/v1/projects/${p.analyticsProject}/design-system`,
        { designSystemVersionId: ids.v1 },
        { ...bobH, 'If-Match': '"2"' },
      )
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .post(
        `/v1/design-implementation-reviews/${review}/decision`,
        { decision: 'approved', notes: 'x' },
        { ...bobH, 'If-Match': '"1"' },
      )
      .expect(404);
    // Bob cannot act in Alice's tenant at all.
    await bob
      .put(`/v1/tenants/${tenant}/members/${ids.dave}/design-roles`, { roles: [] }, h)
      .expect(404);
  });

  it('auditors read but cannot publish, adopt or review', async () => {
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    await dave.get(`/v1/design-systems/${ids.system}`, h).expect(200);
    await designer
      .post(`/v1/design-systems/${ids.system}/versions`, { version: '6.0.0', tokens }, h)
      .expect(403);
    await designer
      .post(
        `/v1/design-briefs/${ids.brief}/implementation-reviews`,
        { pullRequestId: ids.pr, html: page('x') },
        h,
      )
      .expect(403);
    await db.su.query(
      `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
  });
});

describe('capability delivery respects the design gate (DES-006)', () => {
  it('a delivery publishes but leaves a provider task awaiting design re-review in review', async () => {
    const consumerTask = (
      await dave
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Show refunds' }, h)
        .expect(201)
    ).body.id as string;
    let cr = (
      await dave
        .post(
          `/v1/companies/${p.company}/capability-requests`,
          {
            requesterProjectId: p.analyticsProject,
            consumerApplicationId: p.analyticsApp,
            providerApplicationId: p.commerceApp,
            title: 'Refund totals',
            requestedOutcome: 'Orders expose refunds.',
            acceptanceCriteria: ['Refunds are returned'],
            inspectedVersionIds: [p.ordersV1],
            gapEvidence: 'No refund data in 1.0.0.',
            targetEnvironment: 'staging',
            dataClassification: 'internal',
            blockedTaskIds: [consumerTask],
          },
          h,
        )
        .expect(201)
    ).body;
    for (const action of ['triage', 'accept', 'start', 'submit_review'])
      cr = (
        await alice
          .post(
            `/v1/capability-requests/${cr.id}/actions`,
            { action, reason: action },
            ifm(cr.version),
          )
          .expect(200)
      ).body;
    const providerTask = cr.providerTaskId as string;
    for (const s of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [
        providerTask,
        s,
      ]);
    // The provider task's pull request awaits a design re-review.
    await db.su.query(`UPDATE tasks SET design_brief_id = $2 WHERE id = $1`, [
      providerTask,
      ids.brief,
    ]);
    const pr = (
      await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,9,'https://github.com/acme/insights/pull/9','refunds',$6,'main',$6,'open',now()) RETURNING id`,
        [tenant, p.company, ids.repo, providerTask, ids.run, '9'.repeat(40)],
      )
    ).rows[0]!.id;
    const plain = `<!doctype html><html lang="en"><head><title>Plain</title></head><body><main><h1>Plain</h1><p>Totals.</p></main></body></html>`;
    const review = await dave
      .post(
        `/v1/design-briefs/${ids.brief}/implementation-reviews`,
        { pullRequestId: pr, html: plain },
        h,
      )
      .expect(201);
    expect(review.body.status).toBe('re_review_required');

    const ev = (
      await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [p.ordersV1])
    ).rows[0].id as string;
    cr = (
      await client(native.publicUrl, 'alice@alpha.test')
        .post(
          `/v1/capability-requests/${cr.id}/delivery`,
          { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ev], reason: 'Published' },
          ifm(cr.version),
        )
        .expect(200)
    ).body;
    expect(cr.state).toBe('published');
    const held = cr.decisions.find((d: { kind: string }) => d.kind === 'provider_task_held');
    expect(held.reason).toMatch(/pull request #9 awaits design re-review/);
    const state = await db.su.query(`SELECT state FROM tasks WHERE id = $1`, [providerTask]);
    expect(state.rows[0].state).toBe('in_review');
    // Held, so not accepted: no acceptance receipt (ADR-0073).
    const receipts = await db.su.query(
      `SELECT 1 FROM task_acceptance_receipts WHERE task_id = $1`,
      [providerTask],
    );
    expect(receipts.rowCount).toBe(0);
  });
});

describe('native design version compatibility', () => {
  it('keeps numeric token names, historic digests and replay keys compatible', async () => {
    const system = await systems
      .post(`/v1/companies/${p.company}/design-systems`, { name: 'Numeric tokens' }, h)
      .expect(201);
    const url = `/v1/design-systems/${system.body.id}/versions`;
    const tree = {
      '10': { $type: 'dimension', $value: { unit: 'px', value: 0.0001 } },
      '2': { $type: 'fontWeight', $value: 100, $description: 'Accent 🎨' },
    };
    const input = { version: '2.1.0', tokens: tree };
    const key = { ...h, 'Idempotency-Key': 'numeric-token-publish' };
    const first = await systems.post(url, input, key).expect(201);
    expect(first.body.digest).toBe(
      'sha256:49f5137dea8737cd9c8af0b5761afbbae8ec1f4854f5f79f2b90cab155a38605',
    );
    const replay = await alice.post(url, { components: [], ...input }, key).expect(201);
    expect(replay.body).toEqual(first.body);
    const detail = `/v1/design-systems/${system.body.id}`;
    const [original, result] = await Promise.all([
      alice.get(detail, h).expect(200),
      systems.get(detail, h).expect(200),
    ]);
    expect(result.text).toBe(original.text);
    expect(result.headers.etag).toBe(original.headers.etag);
    await systems.get(detail, { ...h, 'If-None-Match': original.headers.etag }).expect(304);
    for (const body of [
      {},
      { version: '00.1.0', tokens: [], x: 1 },
      {
        version: '1.0.0',
        tokens: tree,
        components: [{ name: '-bad', html: '', css: null, extra: true }],
      },
      {
        version: '1.0.0',
        tokens: tree,
        components: [
          { name: 'X', html: 'a', css: '' },
          { name: 'X', html: 'b', css: '' },
        ],
      },
    ]) {
      const [native, old] = await Promise.all([
        systems.post(url, body, h).expect(400),
        alice.post(url, body, h).expect(400),
      ]);
      expect(native.body.errors).toEqual(old.body.errors);
    }
    const project = (
      await alice
        .post(
          `/v1/companies/${p.company}/projects`,
          { name: 'Design trials', slug: 'design-trials' },
          h,
        )
        .expect(201)
    ).body;
    const adoption = `/v1/projects/${project.id}/design-system`;
    const change = { designSystemVersionId: first.body.id };
    const resultCodes = await Promise.all([
      systems.put(adoption, change, ifm(0)),
      alice.put(adoption, change, ifm(0)),
    ]);
    expect(resultCodes.map((r) => r.status).sort()).toEqual([200, 412]);
    expect((await systems.get(adoption, h).expect(200)).body.version).toBe(1);
  });
});
