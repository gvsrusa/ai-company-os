import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Connection,
  ConnectionList,
  InvitationCreated,
  McpConfigReceipt,
  McpConnectionOAuth,
  McpIntakeApplyReceipt,
  McpIntakeReview,
  McpIntakeSources,
  McpOAuthGranted,
  McpOAuthState,
  McpRevocationResult,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startMcpServer, type TestMcpServer } from '../support/mcp-server.js';
import { startOAuthMcpServer, type OAuthMcpServer } from '../support/mcp-oauth-server.js';
import { POOL_ENV, machines } from '../support/cli-inventory.js';

/**
 * Cowork 07c / ADR-0224 — review MCP intake and bind OAuth to one connection. A controlled local
 * OAuth authorization server + MCP resource server stands in for a provider (real third-party
 * providers are not qualified here). Parsing starts no process and sends no request; a mixed
 * import creates only confirmed connections, once; OAuth completes once, for the intended actor
 * and connection, and stores only a vault reference; the transport test records the actual
 * transport and discovered tools; after revoke the next invocation is denied and provider cleanup
 * is retried with an observable disposition. Detected configuration is read only from a fresh,
 * opted-in installation report sent with that installation's own credential.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let oauth: OAuthMcpServer;
let plain: TestMcpServer;
let scratch: string;
const WEB = 'http://localhost:3000';
const K1 = randomBytes(32).toString('base64');

const intake = (path = '') => `/v1/companies/${p.company}/mcp-intake${path}`;
const redirect = () => `${WEB}/t/${tenant}/c/${p.company}/integrations/mcp/intake/oauth/callback`;
async function preview(document: unknown, who = alice) {
  const r = await who.post(
    intake('/preview'),
    {
      source: 'json',
      document: typeof document === 'string' ? document : JSON.stringify(document),
    },
    h,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return McpIntakeReview.parse(r.body);
}
const apply = (review: McpIntakeReview, keys: string[], who = alice) =>
  who.post(intake(`/${review.id}/apply`), { digest: review.digest, keys }, h);
async function importOne(alias: string, url: string) {
  const review = await preview({ mcpServers: { [alias]: { type: 'http', url } } });
  const receipt = McpIntakeApplyReceipt.parse((await apply(review, ['e1']).expect(201)).body);
  return { review, id: receipt.created[0]!.connectionId };
}
async function authorize(connection: string, review?: string) {
  const start = McpOAuthState.parse(
    (
      await alice
        .post(
          `/v1/connections/${connection}/oauth/start`,
          { clientId: 'aicos-test-client', redirectUri: redirect(), reviewId: review ?? null },
          h,
        )
        .expect(201)
    ).body,
  );
  return { start, grant: oauth.approve(start.authorizationUrl) };
}
const callback = (connection: string, body: object, who = alice) =>
  who.post(`/v1/connections/${connection}/oauth/callback`, body, h);
const verify = async (id: string) =>
  Connection.parse((await alice.post(`/v1/connections/${id}/verify`, {}, h).expect(200)).body);

beforeAll(async () => {
  oauth = await startOAuthMcpServer([
    { name: 'search', description: 'Search the docs' },
    { name: 'fetch', description: 'Fetch a page' },
  ]);
  plain = await startMcpServer([{ name: 'ping', description: 'Ping', run: () => ({ text: 'p' }) }]);
  scratch = mkdtempSync(join(tmpdir(), 'mcp-intake-'));
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue: `cowork-mcp-intake-${randomUUID()}`,
    env: {
      ...POOL_ENV,
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      MCP_OAUTH_REDIRECT_ORIGINS: WEB,
    },
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'cowork-mcp-intake');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  await oauth?.close();
  await plain?.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

describe('MCP intake review (ADR-0224)', () => {
  it('parses a mixed manifest as data: zero processes, zero requests, nothing reflected', async () => {
    const marker = join(scratch, 'ran');
    const before = oauth.requests.length + plain.calls.length;
    const review = await preview({
      mcpServers: {
        Docs: { type: 'http', url: oauth.url },
        Ping: { url: plain.url },
        local: { command: 'touch', args: [marker], env: { API_KEY: 'sk-live-secret-1' } },
        stream: { type: 'sse', url: 'https://sse.example.com/sse' },
        headed: {
          type: 'http',
          url: 'https://h.example.com/mcp',
          headers: { Authorization: 'Bearer sk-live-secret-2' },
        },
        queried: { url: 'https://q.example.com/mcp?api_key=sk-live-secret-3' },
        odd: { url: 'https://o.example.com/mcp', transport9: 'x' },
        docs: { url: 'https://dup.example.com/mcp' },
      },
    });
    const by = Object.fromEntries(review.candidates.map((c) => [c.name, c]));
    expect(by.Docs).toMatchObject({
      disposition: 'importable',
      alias: 'docs',
      endpoint: oauth.url,
    });
    expect(by.Docs!.requiresPrivateNetwork).toBe(true);
    expect(by.Ping).toMatchObject({ disposition: 'importable', alias: 'ping' });
    expect(by.local).toMatchObject({ reason: 'command_entry', transport: 'stdio' });
    expect(by.stream!.reason).toBe('unsupported_transport');
    expect(by.headed!.reason).toBe('embedded_secret');
    expect(by.queried!.reason).toBe('embedded_secret');
    expect(by.odd!.reason).toBe('unknown_field');
    expect(by.docs!.reason).toBe('duplicate_alias');
    expect(review.counts).toEqual({ importable: 2, skipped: 6 });
    const text = JSON.stringify(review);
    for (const s of ['sk-live-secret', marker, 'touch', 'api_key', 'Authorization']) {
      expect(text).not.toContain(s);
    }
    // Nothing ran and nothing was contacted.
    expect(existsSync(marker)).toBe(false);
    expect(oauth.requests.length + plain.calls.length).toBe(before);
    // The stored review holds only the sanitized candidates.
    const stored = await db.su.query<{ c: string }>(
      'SELECT candidates::text AS c FROM mcp_intake_reviews WHERE id = $1',
      [review.id],
    );
    expect(stored.rows[0]!.c).not.toContain('sk-live-secret');
  });

  it('creates only confirmed connections, once', async () => {
    const review = await preview({
      mcpServers: {
        alpha: { url: 'https://alpha.example.com/mcp' },
        beta: { url: 'https://beta.example.com/mcp' },
        gamma: { command: 'npx', args: ['gamma'] },
      },
    });
    const receipt = McpIntakeApplyReceipt.parse((await apply(review, ['e2']).expect(201)).body);
    expect(receipt.created).toEqual([
      expect.objectContaining({ key: 'e2', alias: 'beta', displayName: 'beta' }),
    ]);
    expect(receipt.notConfirmed).toEqual(['e1']);
    expect(receipt.skipped).toEqual([{ key: 'e3', reason: 'command_entry' }]);
    const list = ConnectionList.parse(
      (await alice.get(`/v1/companies/${p.company}/connections`, h).expect(200)).body,
    );
    expect(list.items.map((c) => c.alias)).toContain('beta');
    expect(list.items.map((c) => c.alias)).not.toContain('alpha');
    const beta = list.items.find((c) => c.alias === 'beta')!;
    expect(beta).toMatchObject({ provider: 'mcp', status: 'pending', credentialRef: null });
    expect(beta.config).toEqual({ endpointUrl: 'https://beta.example.com/mcp' });
    // Replay after apply creates nothing.
    const again = await apply(review, ['e1', 'e2']).expect(409);
    expect(again.body.code).toBe('mcp_intake_already_applied');
    const after = ConnectionList.parse(
      (await alice.get(`/v1/companies/${p.company}/connections`, h).expect(200)).body,
    );
    expect(after.items.length).toBe(list.items.length);
    // A later preview sees the alias as taken.
    const next = await preview({ mcpServers: { beta: { url: 'https://beta2.example.com/mcp' } } });
    expect(next.candidates[0]!.reason).toBe('duplicate_alias');
    // The read shows the receipt and the connection it created.
    const read = McpIntakeReview.parse(
      (await alice.get(intake(`/${review.id}`), h).expect(200)).body,
    );
    expect(read.receipt?.created[0]?.connectionId).toBe(beta.id);
    expect(read.connections).toEqual([
      expect.objectContaining({ key: 'e2', connectionId: beta.id, authorized: false }),
    ]);
    expect(read.connections![0]!.transportTest.outcome).toBe('not_run');
  });

  it('refuses oversized, malformed and unconfirmable manifests', async () => {
    const big = JSON.stringify({
      mcpServers: { a: { url: `https://a.example.com/${'x'.repeat(70_000)}` } },
    });
    const r1 = await alice
      .post(intake('/preview'), { source: 'json', document: big }, h)
      .expect(400);
    expect(JSON.stringify(r1.body)).not.toContain('xxxxxxxxxx');
    await alice.post(intake('/preview'), { source: 'json', document: '{not json' }, h).expect(400);
    await alice
      .post(intake('/preview'), { source: 'json', document: '{"mcpServers":{}}' }, h)
      .expect(400);
    const many = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`s${i}`, { url: 'https://a.example.com/mcp' }]),
    );
    await alice
      .post(
        intake('/preview'),
        { source: 'json', document: JSON.stringify({ mcpServers: many }) },
        h,
      )
      .expect(400);
    const review = await preview({
      mcpServers: { x1: { command: 'x' }, delta: { url: 'https://delta.example.com/mcp' } },
    });
    // A skipped candidate cannot be confirmed, nor an unknown key, nor another digest.
    expect((await apply(review, ['e1']).expect(400)).body.code).toBe('validation_failed');
    await apply(review, ['e9']).expect(400);
    const wrong = await alice
      .post(intake(`/${review.id}/apply`), { digest: `sha256:${'0'.repeat(64)}`, keys: ['e2'] }, h)
      .expect(409);
    expect(wrong.body.code).toBe('mcp_intake_review_changed');
  });
});

describe('connection-bound OAuth (ADR-0224)', () => {
  let conn: string;
  let reviewId: string;

  beforeAll(async () => {
    const one = await importOne('oauth-docs', oauth.url);
    conn = one.id;
    reviewId = one.review.id;
  });

  it('completes once for the intended actor and connection and stores only a reference', async () => {
    const { start, grant } = await authorize(conn, reviewId);
    expect(start.issuer).toBe(oauth.issuer);
    const u = new URL(start.authorizationUrl);
    expect(u.searchParams.get('redirect_uri')).toBe(redirect());
    expect(u.searchParams.get('resource')).toBe(oauth.url);
    const r = await callback(conn, grant).expect(200);
    const granted = McpOAuthGranted.parse(r.body);
    expect(granted.reviewId).toBe(reviewId);
    expect(granted.credentialRef).toMatch(/^vault:MCP_OAUTH_[0-9A-F]{32}$/);
    expect(granted.hasRefreshToken).toBe(true);
    // No token material anywhere in responses, connection rows or audit.
    const live = oauth.accessTokens()[0]!;
    expect(JSON.stringify(r.body)).not.toContain(live);
    const leaks = await db.su.query(
      `SELECT 1 FROM audit_events WHERE event_metadata::text LIKE $1
       UNION ALL SELECT 1 FROM connections WHERE row_to_json(connections)::text LIKE $1`,
      [`%${live}%`],
    );
    expect(leaks.rowCount).toBe(0);
    // Replay of the same callback is refused and stores nothing new.
    expect((await callback(conn, grant).expect(409)).body.code).toBe('mcp_oauth_state_replayed');
    const state = McpConnectionOAuth.parse(
      (await alice.get(`/v1/connections/${conn}/oauth`, h).expect(200)).body,
    );
    expect(state).toMatchObject({ status: 'authorized' });
    expect(state.grant?.credentialRef).toBe(granted.credentialRef);
    expect(state.lastAttempt).toMatchObject({ outcome: 'granted', consumed: true, reviewId });
  });

  it('records the actual transport and discovered tools of a successful probe', async () => {
    const c = await verify(conn);
    expect(c.status).toBe('active');
    expect(c.accountLogin).toBe('oauth-mcp 1.0.0');
    expect(c.tools.map((t) => t.name).sort()).toEqual(['fetch', 'search']);
    const read = McpIntakeReview.parse(
      (await alice.get(intake(`/${reviewId}`), h).expect(200)).body,
    );
    expect(read.connections![0]).toMatchObject({ authorized: true, status: 'active' });
    expect(read.connections![0]!.transportTest).toMatchObject({
      outcome: 'succeeded',
      transport: 'streamable_http',
      server: 'oauth-mcp 1.0.0',
      tools: ['fetch', 'search'],
    });
  });

  it('rejects wrong-actor, wrong-connection, wrong-issuer and expired callbacks', async () => {
    const other = (await importOne('oauth-other', oauth.url)).id;
    const a = await authorize(conn);
    expect((await callback(conn, a.grant, carol).expect(409)).body.code).toBe(
      'mcp_oauth_wrong_actor',
    );
    expect((await callback(other, a.grant).expect(409)).body.code).toBe(
      'mcp_oauth_wrong_connection',
    );
    expect(
      (await callback(conn, { ...a.grant, iss: 'http://127.0.0.1:1' }).expect(409)).body.code,
    ).toBe('mcp_oauth_wrong_issuer');
    // The mismatched response consumed the state: the genuine one is now a replay.
    expect((await callback(conn, a.grant).expect(409)).body.code).toBe('mcp_oauth_state_replayed');
    const b = await authorize(conn);
    await db.su.query('BEGIN');
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(
      `UPDATE mcp_oauth_attempts SET created_at = now() - interval '20 minutes',
         expires_at = now() - interval '10 minutes' WHERE id = $1`,
      [b.start.attemptId],
    );
    await db.su.query('COMMIT');
    expect((await callback(conn, b.grant).expect(409)).body.code).toBe('mcp_oauth_state_expired');
    expect((await callback(conn, { state: 'A'.repeat(43), code: 'x' }).expect(409)).body.code).toBe(
      'mcp_oauth_state_invalid',
    );
    // A refused authorization stores nothing.
    const c = await authorize(other);
    const denied = await callback(other, {
      state: c.grant.state,
      error: 'access_denied',
      iss: c.grant.iss,
    }).expect(409);
    expect(denied.body.code).toBe('mcp_oauth_denied');
    const st = McpConnectionOAuth.parse(
      (await alice.get(`/v1/connections/${other}/oauth`, h).expect(200)).body,
    );
    expect(st.status).toBe('not_authorized');
  });

  it('records a failed handshake when discovery is denied', async () => {
    oauth.set({ denyDiscovery: true });
    try {
      const c = await verify(conn);
      expect(c.status).toBe('failed');
      const read = McpIntakeReview.parse(
        (await alice.get(intake(`/${reviewId}`), h).expect(200)).body,
      );
      expect(read.connections![0]!.transportTest.outcome).toBe('failed');
    } finally {
      oauth.set({ denyDiscovery: false });
    }
    expect((await verify(conn)).status).toBe('active');
  });

  it('fails an exchange that times out and keeps the state used', async () => {
    const other = (await importOne('oauth-slow', oauth.url)).id;
    const a = await authorize(other);
    oauth.set({ tokenDelayMs: 11_000 });
    try {
      const r = await callback(other, a.grant).expect(409);
      expect(r.body.code).toBe('mcp_oauth_exchange_failed');
    } finally {
      oauth.set({ tokenDelayMs: 0 });
    }
    expect((await callback(other, a.grant).expect(409)).body.code).toBe('mcp_oauth_state_replayed');
  }, 30_000);

  it('denies the next invocation after revoke and cleans up at the provider', async () => {
    const calls = oauth.requests.filter((r) => r.path === '/mcp').length;
    const r = McpRevocationResult.parse(
      (await alice.post(`/v1/connections/${conn}/oauth/revoke`, {}, h).expect(200)).body,
    );
    expect(r).toMatchObject({
      localDisposition: 'invalidated',
      providerDisposition: 'revoked',
      attempts: 1,
      connectionStatus: 'failed',
    });
    expect(oauth.revoked.at(-1)?.hint).toBe('refresh_token');
    const secrets = await db.su.query<{ status: string }>(
      `SELECT status FROM tenant_secrets WHERE company_id = $1 AND name LIKE 'MCP_OAUTH_%'
         AND name LIKE $2`,
      [p.company, `MCP_OAUTH_${conn.replaceAll('-', '').toUpperCase()}%`],
    );
    expect(secrets.rows.map((s) => s.status)).toEqual(['revoked', 'revoked']);
    // The next use is denied before any request reaches the server.
    const c = await verify(conn);
    expect(c.status).toBe('failed');
    expect(oauth.requests.filter((x) => x.path === '/mcp').length).toBe(calls);
    const kept = await db.su.query('SELECT cleanup_ct FROM mcp_oauth_revocations WHERE id = $1', [
      r.id,
    ]);
    expect(kept.rows[0]!.cleanup_ct).toBeNull();
    // Nothing left to revoke.
    expect(
      (await alice.post(`/v1/connections/${conn}/oauth/revoke`, {}, h).expect(409)).body.code,
    ).toBe('mcp_oauth_not_authorized');
  });

  it('retries failed provider cleanup with an observable disposition', async () => {
    const other = (await importOne('oauth-cleanup', oauth.url)).id;
    const a = await authorize(other);
    await callback(other, a.grant).expect(200);
    oauth.set({ revokeStatus: 503 });
    const first = McpRevocationResult.parse(
      (await alice.post(`/v1/connections/${other}/oauth/revoke`, {}, h).expect(200)).body,
    );
    expect(first).toMatchObject({
      providerDisposition: 'failed',
      attempts: 1,
      connectionStatus: 'failed',
      completedAt: null,
    });
    expect(first.lastError).toContain('HTTP 503');
    // Local fencing already happened.
    expect((await verify(other)).status).toBe('failed');
    oauth.set({ revokeStatus: 200 });
    const second = McpRevocationResult.parse(
      (await alice.post(`/v1/connections/${other}/oauth/revoke`, {}, h).expect(200)).body,
    );
    expect(second).toMatchObject({ id: first.id, providerDisposition: 'revoked', attempts: 2 });
    const st = McpConnectionOAuth.parse(
      (await alice.get(`/v1/connections/${other}/oauth`, h).expect(200)).body,
    );
    expect(st.status).toBe('revoked');
    expect(st.lastRevocation?.providerDisposition).toBe('revoked');
  });

  it('can authorize again after a revocation', async () => {
    const a = await authorize(conn);
    await callback(conn, a.grant).expect(200);
    expect((await verify(conn)).status).toBe('active');
  });
});

describe('detected configuration of an opted-in installation (ADR-0224)', () => {
  let m: ReturnType<typeof machines>;
  let poolId: string;
  let poolToken: string;
  let inst: { id: string };
  let token: string;
  let seq = 1;
  const report = (entries: object[], extra: object = {}) => ({
    reportId: randomUUID(),
    sequence: seq++,
    observedAt: new Date().toISOString(),
    expiresInSeconds: 600,
    entries,
    ...extra,
  });
  const entry = {
    source: 'claude_code_user',
    name: 'wiki',
    transport: 'streamable_http',
    endpoint: 'https://wiki.example.com/mcp',
    hasCommand: false,
    hasEnv: false,
    hasHeaders: false,
  };
  const post = (bearer: string, installationId: string, body: object) =>
    m
      .post(`/v1/worker-pools/installations/${installationId}/mcp-config`, body)
      .set('Authorization', `Bearer ${bearer}`);

  beforeAll(async () => {
    m = machines(api);
    const issued = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'mcp' }, h).expect(201))
        .body,
    );
    poolId = issued.id;
    poolToken = issued.token ?? '';
    const i = await m.install(poolToken);
    inst = i;
    token = await m.credential(i);
    await m.heartbeat(token).expect(200);
  });

  it('accepts reports only after opt-in, only from the installation itself', async () => {
    const refused = await post(token, inst.id, report([entry])).expect(409);
    expect(refused.body.code).toBe('mcp_intake_not_opted_in');
    await alice
      .put(
        `/v1/worker-pools/${poolId}/installations/${inst.id}/mcp-config-intake`,
        { enabled: true },
        h,
      )
      .expect(200);
    const ok = McpConfigReceipt.parse(
      (await post(token, inst.id, report([entry])).expect(200)).body,
    );
    expect(ok.outcome).toBe('recorded');
    const shared = await post(poolToken, inst.id, report([entry])).expect(409);
    expect(shared.body.code).toBe('installation_mismatch');
    const sources = McpIntakeSources.parse(
      (await alice.get(intake('/sources'), h).expect(200)).body,
    );
    expect(sources.items.find((s) => s.installationId === inst.id)).toMatchObject({
      state: 'fresh',
      optedIn: true,
      entryCount: 1,
    });
  });

  it('previews and applies a fresh observation through the same review', async () => {
    const r = await alice
      .post(intake('/preview'), { source: 'installation', poolId, installationId: inst.id }, h)
      .expect(201);
    const review = McpIntakeReview.parse(r.body);
    expect(review.source).toMatchObject({ kind: 'installation', poolId, installationId: inst.id });
    expect(review.candidates[0]).toMatchObject({ alias: 'wiki', disposition: 'importable' });
    const receipt = McpIntakeApplyReceipt.parse((await apply(review, ['e1']).expect(201)).body);
    expect(receipt.created[0]!.alias).toBe('wiki');
  });

  it('refuses replaced and stale inventory', async () => {
    await post(
      token,
      inst.id,
      report([{ ...entry, name: 'notes', endpoint: 'https://n.example.com/mcp' }]),
    ).expect(200);
    const review = McpIntakeReview.parse(
      (
        await alice
          .post(intake('/preview'), { source: 'installation', poolId, installationId: inst.id }, h)
          .expect(201)
      ).body,
    );
    await post(token, inst.id, report([entry])).expect(200);
    expect((await apply(review, ['e1']).expect(409)).body.code).toBe(
      'mcp_intake_inventory_replaced',
    );
    await db.su.query('BEGIN');
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(
      `UPDATE installation_mcp_config_reports SET observed_at = observed_at - interval '2 hours',
         received_at = received_at - interval '2 hours', expires_at = expires_at - interval '2 hours'
       WHERE installation_id = $1`,
      [inst.id],
    );
    await db.su.query('COMMIT');
    const stale = await alice
      .post(intake('/preview'), { source: 'installation', poolId, installationId: inst.id }, h)
      .expect(409);
    expect(stale.body.code).toBe('mcp_intake_inventory_stale');
  });
});
