import pg from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  McpIntakeReview,
  McpOAuthState,
  MemberList,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, machines } from '../support/cli-inventory.js';
import { startOAuthMcpServer, type OAuthMcpServer } from '../support/mcp-oauth-server.js';

/**
 * Cowork 07c / ADR-0224 security negatives. Intake, OAuth and revocation are integration
 * management: owners and admins of the tenant only. Members, auditors, suspended admins and other
 * tenants are refused; ids of another company, pool, installation or tenant are not found; a
 * review is applied only by its reviewer and only while fresh; OAuth state is bound to actor,
 * connection, issuer and an allowed redirect; only the installation's own credential reports its
 * configuration; and the database refuses direct reads and writes outside these rules.
 */
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let alice: ApiClient; // owner
let dave: ApiClient; // admin (suspended and reinstated below)
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let oauth: OAuthMcpServer;
const ids: Record<string, string> = {};
const WEB = 'http://localhost:3000';

const intake = (company: string, path = '') => `/v1/companies/${company}/mcp-intake${path}`;
const redirect = (company = p.company) =>
  `${WEB}/t/${tenant}/c/${company}/integrations/mcp/intake/oauth/callback`;
const doc = (servers: object) => ({
  source: 'json',
  document: JSON.stringify({ mcpServers: servers }),
});
async function preview(servers: object, who = alice) {
  const r = await who.post(intake(p.company, '/preview'), doc(servers), h);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return McpIntakeReview.parse(r.body);
}
async function importOne(alias: string, url: string) {
  const review = await preview({ [alias]: { type: 'http', url } });
  const r = await alice
    .post(intake(p.company, `/${review.id}/apply`), { digest: review.digest, keys: ['e1'] }, h)
    .expect(201);
  return r.body.created[0].connectionId as string;
}
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((x) => x.userId === userId)!.version;
}
async function as<T>(ctx: Record<string, string>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('app_runtime', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const [k, v] of Object.entries(ctx))
      await c.query('SELECT set_config($1, $2, true)', [k, v]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}
const code = async (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

beforeAll(async () => {
  oauth = await startOAuthMcpServer();
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-mcp-intake-sec-${randomUUID()}`,
    env: {
      ...POOL_ENV,
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: randomBytes(32).toString('base64'),
      MCP_OAUTH_REDIRECT_ORIGINS: WEB,
    },
  });
  m = machines(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'mcp-intake-sec');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'mcp-intake-other') };
  for (const [who, role] of [
    [dave, 'admin'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await oauth?.close();
});

describe('MCP intake authority (ADR-0224)', () => {
  it('refuses members, auditors, anonymous callers, suspended admins and other tenants', async () => {
    const review = await preview({ docs: { url: 'https://docs.example.com/mcp' } });
    const conn = await importOne('guarded', oauth.url);
    const apply = { digest: review.digest, keys: ['e1'] };
    const reqs = (who: ApiClient, hdr: Record<string, string>) => [
      who.post(
        intake(p.company, '/preview'),
        doc({ a: { url: 'https://a.example.com/mcp' } }),
        hdr,
      ),
      who.get(intake(p.company, '/sources'), hdr),
      who.get(intake(p.company, `/${review.id}`), hdr),
      who.post(intake(p.company, `/${review.id}/apply`), apply, hdr),
      who.get(`/v1/connections/${conn}/oauth`, hdr),
      who.post(
        `/v1/connections/${conn}/oauth/start`,
        { clientId: 'c', redirectUri: redirect() },
        hdr,
      ),
      who.post(`/v1/connections/${conn}/oauth/callback`, { state: 'A'.repeat(43), code: 'x' }, hdr),
      who.post(`/v1/connections/${conn}/oauth/revoke`, {}, hdr),
    ];
    // The auditor of this tenant is forbidden.
    for (const r of reqs(carol, h)) expect((await r).status).toBe(403);
    // Another tenant's owner: not a member here; from their own tenant the ids are not found.
    for (const r of reqs(bob, h)) expect((await r).status).toBe(404);
    for (const r of reqs(bob, bh)) expect([404, 409]).toContain((await r).status);
    // Nothing anonymous.
    await api.anon.post(intake(p.company, '/preview'), doc({}), h).expect(401);
    // A suspended admin can do nothing; reinstated, they can preview again.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    for (const r of reqs(dave, h)) expect((await r).status).toBe(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await preview({ ok: { url: 'https://ok.example.com/mcp' } }, dave);
    // Nothing was created by any refused request.
    const n = await db.su.query("SELECT count(*)::int AS n FROM connections WHERE alias = 'docs'");
    expect(n.rows[0].n).toBe(0);
  });

  it('applies a review only by its reviewer, for its company, while fresh', async () => {
    const review = await preview({ solo: { url: 'https://solo.example.com/mcp' } });
    const body = { digest: review.digest, keys: ['e1'] };
    // Another admin cannot apply someone else's review.
    const other = await dave.post(intake(p.company, `/${review.id}/apply`), body, h).expect(409);
    expect(other.body.code).toBe('mcp_intake_wrong_actor');
    // Under another company of the same tenant the review is not found.
    const globex = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
        .expect(201)
    ).body.id as string;
    await alice.post(intake(globex, `/${review.id}/apply`), body, h).expect(404);
    await alice.get(intake(globex, `/${review.id}`), h).expect(404);
    // Expired: nothing is created.
    await db.su.query('BEGIN');
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(
      `UPDATE mcp_intake_reviews SET created_at = now() - interval '50 minutes',
         expires_at = now() - interval '20 minutes' WHERE id = $1`,
      [review.id],
    );
    await db.su.query('COMMIT');
    const stale = await alice.post(intake(p.company, `/${review.id}/apply`), body, h).expect(409);
    expect(stale.body.code).toBe('mcp_intake_review_expired');
    const n = await db.su.query("SELECT count(*)::int AS n FROM connections WHERE alias = 'solo'");
    expect(n.rows[0].n).toBe(0);
  });

  it('lets only an owner on a permissive deployment import a private target', async () => {
    const review = await preview({ local: { url: 'http://127.0.0.1:9/mcp' } }, dave);
    expect(review.candidates[0]).toMatchObject({ disposition: 'skipped', reason: 'policy_denied' });
    const owner = await preview({ local: { url: 'http://127.0.0.1:9/mcp' } });
    expect(owner.candidates[0]!.disposition).toBe('importable');
  });
});

describe('OAuth binding (ADR-0224)', () => {
  it('binds the redirect destination to an allowed origin and this company', async () => {
    const conn = await importOne('redir', oauth.url);
    const start = (redirectUri: string) =>
      alice.post(`/v1/connections/${conn}/oauth/start`, { clientId: 'c', redirectUri }, h);
    await start('https://evil.example.com/t/x/c/y/integrations/mcp/intake/oauth/callback').expect(
      400,
    );
    await start(`${redirect()}?next=/elsewhere`).expect(400);
    const globex = randomUUID();
    await start(redirect(globex)).expect(400);
    // Another connection's review cannot be named as the return target.
    const review = await preview({ elsewhere: { url: 'https://e.example.com/mcp' } });
    await alice
      .post(
        `/v1/connections/${conn}/oauth/start`,
        { clientId: 'c', redirectUri: redirect(), reviewId: review.id },
        h,
      )
      .expect(400);
    // A non-MCP connection has no OAuth here.
    const http = (
      await alice
        .post(
          `/v1/companies/${p.company}/connections`,
          {
            provider: 'http',
            alias: 'rest',
            displayName: 'REST',
            config: { baseUrl: 'https://rest.example.com', allowedPaths: ['/v1/*'] },
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    await alice
      .post(`/v1/connections/${http}/oauth/start`, { clientId: 'c', redirectUri: redirect() }, h)
      .expect(409);
  });

  it('never lets another tenant or another admin complete an authorization', async () => {
    const conn = await importOne('bound', oauth.url);
    const start = McpOAuthState.parse(
      (
        await alice
          .post(
            `/v1/connections/${conn}/oauth/start`,
            { clientId: 'c', redirectUri: redirect() },
            h,
          )
          .expect(201)
      ).body,
    );
    const grant = oauth.approve(start.authorizationUrl);
    // Another tenant cannot see the attempt at all.
    const foreign = await bob.post(`/v1/connections/${conn}/oauth/callback`, grant, bh).expect(409);
    expect(foreign.body.code).toBe('mcp_oauth_state_invalid');
    // Another admin of the same tenant is the wrong actor.
    const wrong = await dave.post(`/v1/connections/${conn}/oauth/callback`, grant, h).expect(409);
    expect(wrong.body.code).toBe('mcp_oauth_wrong_actor');
    // The state was not consumed by those attempts: the owner completes it.
    await alice.post(`/v1/connections/${conn}/oauth/callback`, grant, h).expect(200);
  });

  it('keeps OAuth rows to operators of the tenant in the database', async () => {
    const owner = { 'app.user_id': ids.alice!, 'app.tenant_id': tenant };
    const seen = (table: string) => (c: pg.Client) =>
      c.query(`SELECT count(*)::int AS n FROM ${table}`).then((r) => r.rows[0].n as number);
    for (const table of ['mcp_oauth_attempts', 'mcp_oauth_grants', 'mcp_intake_reviews']) {
      expect(await as(owner, seen(table))).toBeGreaterThan(0);
      expect(await as({ 'app.user_id': ids.carol!, 'app.tenant_id': tenant }, seen(table))).toBe(0);
      expect(await as({ 'app.user_id': ids.bob!, 'app.tenant_id': tenant }, seen(table))).toBe(0);
    }
    // The API role cannot rewrite an attempt's binding, delete grants or forge a report.
    expect(
      await code(as(owner, (c) => c.query("UPDATE mcp_oauth_attempts SET issuer = 'x'"))),
    ).toBe('42501');
    expect(await code(as(owner, (c) => c.query('DELETE FROM mcp_oauth_grants')))).toBe('42501');
    expect(
      await code(
        as(owner, (c) =>
          c.query(
            `INSERT INTO installation_mcp_config_reports (tenant_id, company_id, pool_id,
               installation_id, report_id, sequence, observed_at, expires_at, entries)
             VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, now(),
               now() + interval '1 minute', '[]')`,
            [tenant, p.company],
          ),
        ),
      ),
    ).toBe('42501');
  });
});

describe('detected configuration (ADR-0224)', () => {
  const report = (sequence: number) => ({
    reportId: randomUUID(),
    sequence,
    observedAt: new Date().toISOString(),
    expiresInSeconds: 600,
    entries: [
      {
        source: 'cursor_user',
        name: 'kb',
        transport: 'streamable_http',
        endpoint: 'https://kb.example.com/mcp',
        hasCommand: false,
        hasEnv: false,
        hasHeaders: false,
      },
    ],
  });
  const post = (bearer: string, installationId: string, body: object) =>
    m
      .post(`/v1/worker-pools/installations/${installationId}/mcp-config`, body)
      .set('Authorization', `Bearer ${bearer}`);
  async function pool(name: string, company = p.company) {
    const issued = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${company}/worker-pools`, { name }, h).expect(201)).body,
    );
    return { id: issued.id, token: issued.token ?? '' };
  }
  async function online(token: string) {
    const inst = await m.install(token);
    const credential = await m.credential(inst);
    await m.heartbeat(credential).expect(200);
    return { inst, credential };
  }
  const optIn = (poolId: string, inst: string, who = alice, hdr = h) =>
    who.put(
      `/v1/worker-pools/${poolId}/installations/${inst}/mcp-config-intake`,
      { enabled: true },
      hdr,
    );

  it('accepts only the installation’s own credential, never a sibling’s or the pool token', async () => {
    const pl = await pool('sib');
    const a = await online(pl.token);
    const b = await online(pl.token);
    await optIn(pl.id, a.inst.id).expect(200);
    await optIn(pl.id, b.inst.id).expect(200);
    expect((await post(b.credential, a.inst.id, report(1)).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    expect((await post(pl.token, a.inst.id, report(1)).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    await post('not-a-credential', a.inst.id, report(1)).expect(401);
    await post(a.credential, a.inst.id, report(1)).expect(200);
    // A preview names the installation's own pool; a sibling pool or company does not find it.
    const other = await pool('other');
    await alice
      .post(
        intake(p.company, '/preview'),
        { source: 'installation', poolId: other.id, installationId: a.inst.id },
        h,
      )
      .expect(404);
    // The sibling installation has no report of its own; A's report is not B's.
    const sib = await alice
      .post(
        intake(p.company, '/preview'),
        { source: 'installation', poolId: pl.id, installationId: b.inst.id },
        h,
      )
      .expect(409);
    expect(sib.body.code).toBe('mcp_intake_inventory_stale');
  });

  it('refuses opt-in and previews from members, auditors and other tenants', async () => {
    const pl = await pool('roles');
    const a = await online(pl.token);
    await optIn(pl.id, a.inst.id, carol).expect(403);
    await optIn(pl.id, a.inst.id, bob, bh).expect(404);
    await optIn(pl.id, a.inst.id).expect(200);
    await post(a.credential, a.inst.id, report(1)).expect(200);
    const body = { source: 'installation', poolId: pl.id, installationId: a.inst.id };
    await carol.post(intake(p.company, '/preview'), body, h).expect(403);
    await bob.post(intake(p.company, '/preview'), body, bh).expect(404);
    // Opted out again: neither new reports nor previews are accepted.
    await alice
      .put(
        `/v1/worker-pools/${pl.id}/installations/${a.inst.id}/mcp-config-intake`,
        { enabled: false },
        h,
      )
      .expect(200);
    expect((await post(a.credential, a.inst.id, report(2)).expect(409)).body.code).toBe(
      'mcp_intake_not_opted_in',
    );
    expect((await alice.post(intake(p.company, '/preview'), body, h).expect(409)).body.code).toBe(
      'mcp_intake_not_opted_in',
    );
  });
});
