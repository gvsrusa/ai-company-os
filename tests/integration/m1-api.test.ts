import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Company, CompanyPage, Me, Problem, Project, ProjectPage, Tenant } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

let db: TestDatabase;
let api: TestApi;
let alice: ApiClient;
let carol: ApiClient;
let alpha: string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  alpha = await createTenant(alice, 'alpha-labs');
  // carol becomes a plain member of alpha (memberships are not API-managed in M1).
  await carol.get('/v1/me').expect(200);
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE oidc_subject = (SELECT oidc_subject FROM users WHERE display_name = 'Carol Alpha')`,
    [alpha],
  );
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('identity (M1-10)', () => {
  it('GET /v1/me returns the caller and memberships, never tokens', async () => {
    const r = await alice.get('/v1/me').expect(200);
    const me = Me.parse(r.body);
    expect(me.displayName).toBe('Alice Alpha');
    expect(me.memberships).toEqual([
      {
        tenantId: alpha,
        tenantSlug: 'alpha-labs',
        tenantName: 'Tenant alpha-labs',
        role: 'owner',
        state: 'active',
      },
    ]);
    expect(JSON.stringify(r.body)).not.toMatch(/eyJ/);
  });
  it('maps the same OIDC subject to one internal user across requests', async () => {
    await alice.get('/v1/me').expect(200);
    await alice.get('/v1/me').expect(200);
    const n = await db.su.query(
      `SELECT count(*)::int AS n FROM users WHERE display_name = 'Alice Alpha'`,
    );
    expect(n.rows[0].n).toBe(1);
  });
});

describe('tenant creation (M1-12)', () => {
  it('creates tenant with caller as owner; GET returns role', async () => {
    const id = await createTenant(alice, 'second-tenant');
    const r = await alice.get(`/v1/tenants/${id}`).expect(200);
    expect(Tenant.parse(r.body)).toMatchObject({ id, slug: 'second-tenant', role: 'owner' });
  });
  it('rejects duplicate slugs with 409 problem', async () => {
    const r = await alice.post('/v1/tenants', { slug: 'alpha-labs', name: 'Dup' }).expect(409);
    expect(Problem.parse(r.body).code).toBe('conflict');
  });
  it('replays the same Idempotency-Key + body without creating twice', async () => {
    const h = { 'Idempotency-Key': 'tenant-create-0001' };
    const first = await alice
      .post('/v1/tenants', { slug: 'idem-tenant', name: 'Idem' }, h)
      .expect(201);
    const second = await alice
      .post('/v1/tenants', { slug: 'idem-tenant', name: 'Idem' }, h)
      .expect(201);
    expect(second.body).toEqual(first.body);
    const n = await db.su.query(
      `SELECT count(*)::int AS n FROM tenants WHERE slug = 'idem-tenant'`,
    );
    expect(n.rows[0].n).toBe(1);
  });
  it('rejects the same Idempotency-Key with a different body (422)', async () => {
    const h = { 'Idempotency-Key': 'tenant-create-0002' };
    await alice.post('/v1/tenants', { slug: 'idem-two', name: 'Two' }, h).expect(201);
    const r = await alice.post('/v1/tenants', { slug: 'idem-three', name: 'Three' }, h).expect(422);
    expect(r.body.code).toBe('idempotency_key_reuse');
  });
  it('answers concurrent duplicates from one record', async () => {
    const h = { 'Idempotency-Key': 'tenant-create-race' };
    const rs = await Promise.all(
      [1, 2, 3].map(() => alice.post('/v1/tenants', { slug: 'race-tenant', name: 'Race' }, h)),
    );
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
  });
  it('writes tenant + membership + audit + outbox atomically', async () => {
    const id = await createTenant(alice, 'atomic-tenant');
    const a = await db.su.query(
      `SELECT action, actor_type, correlation_id FROM audit_events WHERE tenant_id = $1`,
      [id],
    );
    expect(a.rows).toEqual([
      expect.objectContaining({ action: 'tenant.created', actor_type: 'human' }),
    ]);
    const o = await db.su.query(`SELECT event_type FROM outbox_events WHERE tenant_id = $1`, [id]);
    expect(o.rows).toEqual([{ event_type: 'TenantCreated' }]);
  });
});

describe('companies (M1-13)', () => {
  let company: Company;

  it('creates, reads with ETag, and lists', async () => {
    const r = await alice
      .post(`/v1/tenants/${alpha}/companies`, { slug: 'acme', name: 'Acme' })
      .expect(201);
    company = Company.parse(r.body);
    expect(r.headers.etag).toBe('"1"');
    expect(company).toMatchObject({ tenantId: alpha, slug: 'acme', status: 'active', version: 1 });
    const g = await alice.get(`/v1/companies/${company.id}`, { 'X-Tenant-Id': alpha }).expect(200);
    expect(g.body).toEqual(r.body);
    expect(g.headers.etag).toBe('"1"');
  });

  it('paginates with keyset cursors without gaps or duplicates', async () => {
    for (const s of ['co-b', 'co-c', 'co-d', 'co-e'])
      await alice.post(`/v1/tenants/${alpha}/companies`, { slug: s, name: s }).expect(201);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      const page = CompanyPage.parse(
        (await alice.get(`/v1/tenants/${alpha}/companies${q}`).expect(200)).body,
      );
      seen.push(...page.items.map((c) => c.slug));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual(['acme', 'co-b', 'co-c', 'co-d', 'co-e']);
    expect(pages).toBe(3);
  });

  it('rejects tampered cursors and out-of-range limits', async () => {
    expect(
      (await alice.get(`/v1/tenants/${alpha}/companies?cursor=abc.def`).expect(400)).body.code,
    ).toBe('invalid_cursor');
    expect(
      (await alice.get(`/v1/tenants/${alpha}/companies?limit=1000`).expect(400)).body.code,
    ).toBe('validation_failed');
  });

  it('updates with If-Match and bumps version', async () => {
    const r = await alice
      .patch(
        `/v1/companies/${company.id}`,
        { name: 'Acme Corp' },
        { 'X-Tenant-Id': alpha, 'If-Match': '"1"' },
      )
      .expect(200);
    expect(r.body).toMatchObject({ name: 'Acme Corp', version: 2 });
    expect(r.headers.etag).toBe('"2"');
  });

  it('rejects a stale If-Match with 412 and leaves data unchanged', async () => {
    const r = await alice
      .patch(
        `/v1/companies/${company.id}`,
        { name: 'Stale write' },
        { 'X-Tenant-Id': alpha, 'If-Match': '"1"' },
      )
      .expect(412);
    expect(r.body.code).toBe('precondition_failed');
    expect(r.headers.etag).toBe('"2"');
    const g = await alice.get(`/v1/companies/${company.id}`, { 'X-Tenant-Id': alpha }).expect(200);
    expect(g.body.name).toBe('Acme Corp');
  });

  it('requires If-Match (428)', async () => {
    const r = await alice
      .patch(`/v1/companies/${company.id}`, { name: 'x' }, { 'X-Tenant-Id': alpha })
      .expect(428);
    expect(r.body.code).toBe('precondition_required');
  });

  it('serializes concurrent updates: exactly one wins per version', async () => {
    const rs = await Promise.all(
      ['A', 'B', 'C'].map((n) =>
        alice.patch(
          `/v1/companies/${company.id}`,
          { name: `Race ${n}` },
          { 'X-Tenant-Id': alpha, 'If-Match': '"2"' },
        ),
      ),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([200, 412, 412]);
  });

  it('member cannot create or update companies (403) but can read', async () => {
    expect(
      (await carol.post(`/v1/tenants/${alpha}/companies`, { slug: 'nope', name: 'x' }).expect(403))
        .body.code,
    ).toBe('forbidden');
    await carol
      .patch(
        `/v1/companies/${company.id}`,
        { name: 'x' },
        { 'X-Tenant-Id': alpha, 'If-Match': '"3"' },
      )
      .expect(403);
    await carol.get(`/v1/companies/${company.id}`, { 'X-Tenant-Id': alpha }).expect(200);
  });

  it('duplicate company slug in tenant → 409', async () => {
    expect(
      (
        await alice
          .post(`/v1/tenants/${alpha}/companies`, { slug: 'acme', name: 'Again' })
          .expect(409)
      ).body.code,
    ).toBe('conflict');
  });

  it('records audit with actor, correlation id and no secrets', async () => {
    const cid = crypto.randomUUID();
    await alice
      .post(
        `/v1/tenants/${alpha}/companies`,
        { slug: 'audited', name: 'Audited' },
        { 'X-Request-Id': cid },
      )
      .expect(201);
    const r = await db.su.query(
      `SELECT a.*, u.display_name FROM audit_events a JOIN users u ON u.id = a.actor_id WHERE correlation_id = $1`,
      [cid],
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      action: 'company.created',
      resource_type: 'company',
      display_name: 'Alice Alpha',
      tenant_id: alpha,
    });
    expect(JSON.stringify(r.rows[0].event_metadata)).not.toMatch(/eyJ|Bearer|password/i);
    const o = await db.su.query(
      `SELECT payload FROM outbox_events WHERE payload->>'correlationId' = $1`,
      [cid],
    );
    expect(o.rows[0].payload).toMatchObject({ slug: 'audited' });
  });

  it('a failed update writes no audit event', async () => {
    const before = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1`,
      [alpha],
    );
    await alice
      .patch(
        `/v1/companies/${company.id}`,
        { name: 'x' },
        { 'X-Tenant-Id': alpha, 'If-Match': '"1"' },
      )
      .expect(412);
    const after = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1`,
      [alpha],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

describe('projects (M1-14)', () => {
  let companyId: string;
  beforeAll(async () => {
    companyId = (
      await alice
        .post(`/v1/tenants/${alpha}/companies`, { slug: 'proj-host', name: 'Host' })
        .expect(201)
    ).body.id;
  });

  it('member can create a project; it lists and reads back', async () => {
    const r = await carol
      .post(
        `/v1/companies/${companyId}/projects`,
        {
          slug: 'analytics',
          name: 'Analytics Platform',
          description: 'Uses the approved Commerce API',
        },
        { 'X-Tenant-Id': alpha },
      )
      .expect(201);
    const p = Project.parse(r.body);
    expect(p).toMatchObject({ tenantId: alpha, companyId, slug: 'analytics', version: 1 });
    const list = ProjectPage.parse(
      (await alice.get(`/v1/companies/${companyId}/projects`, { 'X-Tenant-Id': alpha }).expect(200))
        .body,
    );
    expect(list.items.map((x) => x.id)).toEqual([p.id]);
    expect(
      (await alice.get(`/v1/projects/${p.id}`, { 'X-Tenant-Id': alpha }).expect(200)).body,
    ).toEqual(r.body);
  });

  it('rejects tenantId/companyId smuggled in the body (400)', async () => {
    const r = await alice
      .post(
        `/v1/companies/${companyId}/projects`,
        { slug: 'smuggle', name: 'x', tenantId: crypto.randomUUID() },
        { 'X-Tenant-Id': alpha },
      )
      .expect(400);
    expect(r.body.code).toBe('validation_failed');
    expect(r.body.errors[0].message).toMatch(/unrecognized/i);
  });

  it('duplicate slug in same company → 409; same slug in another company → 201', async () => {
    await alice
      .post(
        `/v1/companies/${companyId}/projects`,
        { slug: 'analytics', name: 'dup' },
        { 'X-Tenant-Id': alpha },
      )
      .expect(409);
    const other = (
      await alice
        .post(`/v1/tenants/${alpha}/companies`, { slug: 'other-host', name: 'Other' })
        .expect(201)
    ).body.id;
    await alice
      .post(
        `/v1/companies/${other}/projects`,
        { slug: 'analytics', name: 'ok' },
        { 'X-Tenant-Id': alpha },
      )
      .expect(201);
  });

  it('unknown company → 404', async () => {
    await alice
      .post(
        `/v1/companies/${crypto.randomUUID()}/projects`,
        { slug: 'ghost', name: 'g' },
        { 'X-Tenant-Id': alpha },
      )
      .expect(404);
    await alice
      .get(`/v1/companies/${crypto.randomUUID()}/projects`, { 'X-Tenant-Id': alpha })
      .expect(404);
  });
});
