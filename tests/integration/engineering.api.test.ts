import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Connection, DesignBriefDetail, DesignConcept } from '@aicos/contracts';
import { signGitHubPayload, tenantSecretPrefix } from '@aicos/integrations';
import { closeRenderer } from '../reference-api/src/design/renderer.js';
import { startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let rustCarol: ApiClient;
let alice: ApiClient;
let carol: ApiClient;
let p: Portfolio;
let tenant: string;
const ref = (name: string) => `env:${tenantSecretPrefix(tenant)}${name}`;
const secret = `test-only-webhook-secret-${randomUUID()}`;
let h: Record<string, string>;

const page = (title: string, extra = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title><style>body{font-family:sans-serif;margin:2rem;color:#111;background:#fff}</style></head><body><main><h1>${title}</h1><p>Order summary for the analytics team.</p>${extra}</main></body></html>`;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  // Multi-tenant install: no operator-shared secret references (ADR-0028).
  delete process.env.SHARED_SECRET_REFS;
  tenant = await createTenant(alice, 'eng-tenant');
  native = await startNative(db.runtimeUrl, { [ref('WEBHOOK_SECRET').slice(4)]: secret });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  rustCarol = client(native.publicUrl, 'carol@alpha.test');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  await carol.get('/v1/me').expect(200);
  await db.su.query(
    `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE display_name = 'Carol Alpha'`,
    [tenant],
  );
  // DES-002: alice designs; carol designs and approves as creative director.
  for (const [name, roles] of [
    ['Alice Alpha', ['product_designer']],
    ['Carol Alpha', ['creative_director', 'product_designer']],
  ] as const) {
    const id = (
      await db.su.query<{ id: string }>(`SELECT id FROM users WHERE display_name = $1`, [name])
    ).rows[0]!.id;
    await alice.put(`/v1/tenants/${tenant}/members/${id}/design-roles`, { roles }).expect(200);
  }
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await closeRenderer();
  await api.close();
  await db.drop();
});

describe('design workflow (DES-001..004, DES-007)', () => {
  let briefId: string;
  let conceptA: string;
  let conceptB: string;

  it('creates a brief with journeys and acceptance criteria', async () => {
    const r = await rustAlice
      .post(
        `/v1/projects/${p.analyticsProject}/design-briefs`,
        {
          title: 'Order insights screen',
          problem: 'Analysts cannot see order trends',
          audience: 'Analysts',
          journeys: ['Open insights', 'Compare weeks'],
          acceptanceCriteria: ['Shows weekly totals', 'Works at 390px'],
        },
        h,
      )
      .expect(201);
    briefId = r.body.id;
    expect(r.body).toMatchObject({
      status: 'exploring',
      approvedConceptId: null,
      journeys: ['Open insights', 'Compare weeks'],
    });
  });

  it('renders submitted concepts at both viewports with stored screenshots', async () => {
    const r = await alice
      .post(
        `/v1/design-briefs/${briefId}/concepts`,
        { title: 'Ledger', rationale: 'Dense table for experts', html: page('Ledger') },
        h,
      )
      .expect(201);
    const c = DesignConcept.parse(r.body);
    conceptA = c.id;
    expect(c.renderStatus).toBe('rendered');
    expect(c.renders.map((x) => x.viewport)).toEqual(['desktop', 'narrow']);
    expect(c.renders.every((x) => x.a11yCritical + x.a11ySerious === 0)).toBe(true);
    const shot = await request(api.server)
      .get(`/v1/artifacts/${c.renders[0]!.screenshotArtifactId}`)
      .set(
        'Authorization',
        `Bearer ${await import('../support/api.js').then((m) => m.tokenFor('alice@alpha.test'))}`,
      )
      .set(h)
      .expect(200);
    expect(shot.headers['content-type']).toBe('image/png');
    expect(shot.headers['content-security-policy']).toContain('sandbox');
  });

  it('refuses approval with only one concept (DES-007)', async () => {
    const r = await rustCarol
      .post(
        `/v1/design-briefs/${briefId}/reviews`,
        { conceptId: conceptA, decision: 'approved', notes: 'ok' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(409);
    expect(r.body.detail).toMatch(/at least two rendered concepts/);
  });

  it('refuses approval of a concept with blocking accessibility findings (DES-004)', async () => {
    const bad = await rustCarol
      .post(
        `/v1/design-briefs/${briefId}/concepts`,
        {
          title: 'Low contrast',
          rationale: 'Muted',
          html: page(
            'Muted',
            '<p style="color:#ccc">faint</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
          ),
        },
        h,
      )
      .expect(201);
    expect(bad.body.renders[0].a11yCritical + bad.body.renders[0].a11ySerious).toBeGreaterThan(0);
    const r = await rustAlice
      .post(
        `/v1/design-briefs/${briefId}/reviews`,
        { conceptId: bad.body.id, decision: 'approved', notes: 'nice' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(409);
    expect(r.body.detail).toMatch(/accessibility findings/);
  });

  it('refuses self-approval (separation of duties)', async () => {
    const r = await alice
      .post(
        `/v1/design-briefs/${briefId}/concepts`,
        { title: 'Workbench', rationale: 'Split pane', html: page('Workbench') },
        h,
      )
      .expect(201);
    conceptB = r.body.id;
    await rustAlice
      .post(
        `/v1/design-briefs/${briefId}/reviews`,
        { conceptId: conceptB, decision: 'approved', notes: 'mine' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(403);
  });

  it('another reviewer approves; the brief records the approved concept', async () => {
    await rustCarol
      .post(
        `/v1/design-briefs/${briefId}/reviews`,
        { conceptId: conceptA, decision: 'changes_requested', notes: 'Too dense on mobile' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(201);
    const approvals = await Promise.all(
      [rustCarol, carol].map((c) =>
        c.post(
          `/v1/design-briefs/${briefId}/reviews`,
          { conceptId: conceptB, decision: 'approved', notes: 'Clear hierarchy, passes checks' },
          { ...h, 'If-Match': '"1"' },
        ),
      ),
    );
    expect(approvals.map((r) => r.status).sort()).toEqual([201, 412]);
    const d = DesignBriefDetail.parse(
      (await alice.get(`/v1/design-briefs/${briefId}`, h).expect(200)).body,
    );
    const nativeDetail = await rustAlice.get(`/v1/design-briefs/${briefId}`, h).expect(200);
    expect(nativeDetail.body).toEqual(d);
    expect(nativeDetail.headers.etag).toBe('"2"');
    const url = `/v1/projects/${p.analyticsProject}/design-briefs`;
    const [old, current] = await Promise.all([
      alice.get(url, h).expect(200),
      rustAlice.get(url, h).expect(200),
    ]);
    expect(current.text).toBe(old.text);
    expect(current.headers.etag).toBe(old.headers.etag);
    expect(d.brief).toMatchObject({ status: 'approved', approvedConceptId: conceptB, version: 2 });
    expect(d.reviews.map((r) => r.decision)).toEqual(['changes_requested', 'approved']);
    await carol
      .post(
        `/v1/design-briefs/${briefId}/concepts`,
        { title: 'Late', rationale: 'x', html: page('Late') },
        h,
      )
      .expect(409);
  });

  it('both servers finish one pending concept with one pair of screenshots', async () => {
    const inserted = await db.su.query<{ id: string }>(
      `INSERT INTO design_concepts (tenant_id,company_id,brief_id,title,rationale,prototype_artifact_id,author_type,author_id)
       SELECT tenant_id,company_id,brief_id,title,rationale,prototype_artifact_id,author_type,author_id
       FROM design_concepts WHERE id=$1 RETURNING id`,
      [conceptA],
    );
    const key = inserted.rows[0]!.id;
    const url = `/v1/design-concepts/${key}/render`;
    const [left, right] = await Promise.all([
      rustAlice.post(url, {}, h).expect(200),
      alice.post(url, {}, h).expect(200),
    ]);
    expect(left.body).toEqual(right.body);
    expect(left.body.renders).toHaveLength(2);
    expect(left.headers.etag).toEqual(right.headers.etag);
    const audit = await db.su.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE resource_id=$1 AND action='design_concept.rendered'",
      [key],
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('serves HTML prototypes as inert text, never as HTML', async () => {
    const d = DesignBriefDetail.parse(
      (await alice.get(`/v1/design-briefs/${briefId}`, h).expect(200)).body,
    );
    const r = await alice.get(`/v1/artifacts/${d.concepts[0]!.prototypeArtifactId}`, h).expect(200);
    expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('auditors cannot design or review', async () => {
    const dave = await api.as('dave@alpha.test');
    await dave.get('/v1/me').expect(200);
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'auditor' FROM users WHERE display_name = 'Dave Alpha'`,
      [h['X-Tenant-Id']],
    );
    await dave
      .post(
        `/v1/projects/${p.analyticsProject}/design-briefs`,
        { title: 'x', problem: 'x', audience: 'x', journeys: ['x'], acceptanceCriteria: ['x'] },
        h,
      )
      .expect(403);
  });
});

describe('Integration Hub: connections and webhooks (INT-001, INT-011)', () => {
  let connectionId: string;

  it('stores only a secret reference and fails verification when the secret is absent', async () => {
    const c = Connection.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/connections`,
            {
              displayName: 'GitHub (test)',
              credentialRef: ref('MISSING_TOKEN'),
              webhookSecretRef: ref('WEBHOOK_SECRET'),
            },
            h,
          )
          .expect(201)
      ).body,
    );
    connectionId = c.id;
    expect(c.status).toBe('pending');
    const v = Connection.parse(
      (await alice.post(`/v1/connections/${c.id}/verify`, {}, h).expect(200)).body,
    );
    expect(v).toMatchObject({ status: 'failed', accountLogin: null });
    expect(v.lastError).toMatch(/not available to the API/);
    const raw = await db.su.query(
      `SELECT row_to_json(c)::text AS j FROM connections c WHERE id = $1`,
      [c.id],
    );
    expect(raw.rows[0].j).not.toMatch(/ghp_|gho_|github_pat_/);
  });

  it('rejects secret values and non-reference strings as credentials', async () => {
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'x', credentialRef: 'ghp_realtokenvalue123456' },
        h,
      )
      .expect(400);
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'x', credentialRef: 'env:lower' },
        h,
      )
      .expect(400);
  });

  it('refuses secret references outside the organization’s namespace (platform or other tenants)', async () => {
    for (const credentialRef of [
      'env:GITHUB_TOKEN',
      'env:DATABASE_URL',
      `env:${tenantSecretPrefix('9f9e8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b')}GITHUB`,
    ]) {
      const r = await alice
        .post(`/v1/companies/${p.company}/connections`, { displayName: 'x', credentialRef }, h)
        .expect(400);
      expect(r.body.errors[0].path).toBe('credentialRef');
    }
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'x', credentialRef: ref('X'), webhookSecretRef: 'env:PATH' },
        h,
      )
      .expect(400);
  });

  it('members cannot manage connections', async () => {
    await carol
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'x', credentialRef: 'env:GITHUB_TOKEN' },
        h,
      )
      .expect(403);
  });

  it('accepts only correctly signed deliveries, records each once, and invalidates matching PRs', async () => {
    process.env[ref('WEBHOOK_SECRET').slice(4)] = secret;
    await db.su.query(
      `UPDATE connections SET status = 'active', account_login = 'test', last_verified_at = now() WHERE id = $1`,
      [connectionId],
    );
    // Arrange a recorded PR on a repository bound to this connection.
    const repo = await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, verification_status, observed_at, connection_id, created_by)
       SELECT tenant_id, company_id, id, 'github', 'acme-demo', 'orders', 'github', 'https://github.com/acme-demo/orders', 'verified', now(), $2, gen_random_uuid() FROM applications WHERE id = $1 RETURNING id`,
      [p.commerceApp, connectionId],
    );
    const task = (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'pr host' }, h)
        .expect(201)
    ).body.id;
    const run = await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by) SELECT tenant_id, id, 'wh-agent', 'A', 'E', 'x', $2, ARRAY['ollama:qwen3:4b'], gen_random_uuid() FROM companies WHERE id = $1 RETURNING id`,
      [p.company, `sha256:${'a'.repeat(64)}`],
    );
    const runRow = await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'ollama', 'qwen3:4b', 'x', $4, '{}', '{}', gen_random_uuid(), 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [task, run.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`],
    );
    const pr = await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       SELECT tenant_id, company_id, $1, $2, $3, 7, 'https://github.com/acme-demo/orders/pull/7', 'b', $4, 'main', $4, 'open', now() FROM tasks WHERE id = $2 RETURNING id`,
      [repo.rows[0]!.id, task, runRow.rows[0]!.id, 'a'.repeat(40)],
    );
    const body = Buffer.from(
      JSON.stringify({
        action: 'synchronize',
        number: 7,
        repository: { full_name: 'acme-demo/orders' },
      }),
    );
    const send = (sig: string | undefined, delivery = 'delivery-1', conn = connectionId) => {
      const r = request(native.publicUrl)
        .post(`/webhooks/github/${conn}`)
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', delivery);
      if (sig) r.set('X-Hub-Signature-256', sig);
      return r.send(body.toString('utf8'));
    };
    await send(undefined).expect(401);
    await send(signGitHubPayload(body, 'wrong-secret')).expect(401);
    await send(signGitHubPayload(body, secret), 'delivery-1', randomUUID()).expect(401);
    expect((await send(signGitHubPayload(body, secret)).expect(202)).body).toEqual({
      status: 'recorded',
    });
    expect((await send(signGitHubPayload(body, secret)).expect(202)).body).toEqual({
      status: 'duplicate',
    });
    const rows = await db.su.query(
      `SELECT count(*)::int AS n FROM webhook_deliveries WHERE connection_id = $1`,
      [connectionId],
    );
    expect(rows.rows[0].n).toBe(1);
    const stale = await db.su.query(`SELECT needs_refresh FROM pull_requests WHERE id = $1`, [
      pr.rows[0]!.id,
    ]);
    expect(stale.rows[0].needs_refresh).toBe(true);
    // Tampered body with a valid-looking signature for the original body.
    const tampered = Buffer.from(
      JSON.stringify({
        action: 'closed',
        number: 7,
        repository: { full_name: 'acme-demo/orders' },
      }),
    );
    await request(native.publicUrl)
      .post(`/webhooks/github/${connectionId}`)
      .set('Content-Type', 'application/json')
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'delivery-2')
      .set('X-Hub-Signature-256', signGitHubPayload(body, secret))
      .send(tampered.toString('utf8'))
      .expect(401);
    const path = `/v1/tasks/${task}/evidence`;
    const original = await alice.get(path, h).expect(200);
    const migrated = await rustAlice.get(path, h).expect(200);
    expect(migrated.body).toEqual(original.body);
    expect(migrated.headers.etag).toBe(original.headers.etag);
    const ev = migrated.body;
    expect(ev.pullRequests[0]).toMatchObject({ number: 7, needsRefresh: true });
  });
});

describe('M4 routes are tenant-isolated', () => {
  it('another tenant gets 404 on briefs, connections, artifacts, evidence and PR refresh', async () => {
    const bob = await api.as('bob@beta.test');
    const beta = await createTenant(bob, 'beta-eng');
    const brief = (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/design-briefs`,
          {
            title: 'Private',
            problem: 'x',
            audience: 'x',
            journeys: ['x'],
            acceptanceCriteria: ['x'],
          },
          h,
        )
        .expect(201)
    ).body.id;
    const anyArtifact = (
      await db.su.query<{ id: string }>(`SELECT id FROM artifacts WHERE tenant_id = $1 LIMIT 1`, [
        h['X-Tenant-Id'],
      ])
    ).rows[0]!.id;
    const anyPr = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM pull_requests WHERE tenant_id = $1 LIMIT 1`,
        [h['X-Tenant-Id']],
      )
    ).rows[0]!.id;
    const anyTask = (
      await db.su.query<{ id: string }>(`SELECT id FROM tasks WHERE tenant_id = $1 LIMIT 1`, [
        h['X-Tenant-Id'],
      ])
    ).rows[0]!.id;
    const rustBob = client(native.publicUrl, 'bob@beta.test');
    for (const hdr of [{ 'X-Tenant-Id': beta }, h]) {
      await rustBob.get(`/v1/tasks/${anyTask}`, hdr).expect(404);
      await rustBob.get(`/v1/tasks/${anyTask}/evidence`, hdr).expect(404);
      await rustBob.get(`/v1/pull-requests/${anyPr}`, hdr).expect(404);
      for (const [m, path, b] of [
        ['get', `/v1/design-briefs/${brief}`],
        [
          'post',
          `/v1/design-briefs/${brief}/concepts`,
          { title: 'x', rationale: 'x', html: page('x') },
        ],
        ['get', `/v1/projects/${p.analyticsProject}/design-briefs`],
        ['get', `/v1/companies/${p.company}/connections`],
        ['get', `/v1/artifacts/${anyArtifact}`],
        ['post', `/v1/pull-requests/${anyPr}/refresh`, {}],
        ['get', `/v1/tasks/${anyTask}/evidence`],
      ] as const) {
        const r = m === 'get' ? await bob.get(path, hdr) : await bob.post(path, b, hdr);
        expect({ path, status: r.status }).toEqual({ path, status: 404 });
      }
    }
    // Refreshing writes the pull request, evidence and stale knowledge: auditors are refused.
    const before = await db.su.query(`SELECT * FROM pull_requests WHERE id = $1`, [anyPr]);
    const dave = await api.as('dave@alpha.test');
    const r = await dave.post(`/v1/pull-requests/${anyPr}/refresh`, {}, h).expect(403);
    expect(r.body.code).toBe('forbidden');
    const after = await db.su.query(`SELECT * FROM pull_requests WHERE id = $1`, [anyPr]);
    expect(after.rows).toEqual(before.rows);
  });
});
