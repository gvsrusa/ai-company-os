import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GatewayClaimed,
  GatewayPairingIssued,
  InvitationCreated,
  MemberList,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, machines, sha, type Machine } from '../support/cli-inventory.js';
import { claimBody, gatewayWorker } from '../support/gateway-pairing.js';

/**
 * Cowork 12c / ADR-0241 security: only an active owner or admin of the tenant approves, reads,
 * tests or revokes a gateway route; members, auditors, suspended admins, other tenants and a
 * mismatched pool, company or installation find nothing. Only the challenged installation claims
 * or reports, with its own credential. The database admits only refused mode tests, never a
 * claim, revision or report rewrite from the API role, and answers nothing to a non-member. Real
 * PostgreSQL (RLS) and Keycloak tokens.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let w: ReturnType<typeof gatewayWorker>;
let alice: ApiClient; // owner
let dave: ApiClient; // admin, suspended and reinstated below
let carol: ApiClient; // auditor, briefly a member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const PEER = sha('a');

const base = (poolId: string, inst: string) =>
  `/v1/worker-pools/${poolId}/installations/${inst}/gateways`;
const pairBody = (o: Record<string, unknown> = {}) => ({
  endpoint: 'wss://gw.example.com',
  label: 'Gateway',
  credentialSecret: null,
  ...o,
});
async function pool(name: string, who = alice, headers = h, company = p.company) {
  const issued = WorkerPoolIssued.parse(
    (await who.post(`/v1/companies/${company}/worker-pools`, { name }, headers).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}
async function online(poolToken: string): Promise<{ inst: Machine; token: string }> {
  const inst = await m.install(poolToken);
  const token = await m.credential(inst);
  await m.heartbeat(token).expect(200);
  return { inst, token };
}
async function paired(poolId: string, inst: Machine, token: string) {
  const c = GatewayPairingIssued.parse(
    (await alice.post(base(poolId, inst.id), pairBody(), h).expect(201)).body,
  );
  const cl = GatewayClaimed.parse(
    (await w.claim(token, inst.id, claimBody(c.pairingText, PEER)).expect(200)).body,
  );
  return { c, cl };
}
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((x) => x.userId === userId)!.version;
}
const rows = async (table: string, inst: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM ${table} WHERE installation_id = $1`,
        [inst],
      )
    ).rows[0]!.n,
  );
const revocations = async (peer: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        'SELECT count(*) AS n FROM gateway_revocations WHERE peer_id = $1',
        [peer],
      )
    ).rows[0]!.n,
  );
async function asRuntime<T>(ctx: Record<string, string>, fn: (c: pg.Client) => Promise<T>) {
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
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: { ...POOL_ENV, SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 },
  });
  m = machines(api);
  w = gatewayWorker(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'gw-sec');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'gw-sec-other') };
  for (const [who, role] of [
    [dave, 'admin'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [name, who] of [
    ['alice', alice],
    ['dave', dave],
    ['carol', carol],
    ['bob', bob],
  ] as const)
    ids[name] = (await who.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('gateway pairing security (ADR-0241)', () => {
  it('only an active owner or admin of the tenant approves, reads, tests or revokes', async () => {
    const pl = await pool('roles');
    const { inst, token } = await online(pl.token);
    const { c } = await paired(pl.id, inst, token);
    const peer = `${base(pl.id, inst.id)}/${c.peerId}`;
    const test = { mode: 'default', autonomy: 'supervised', revision: 1, generation: 1 };
    const rv = { kind: 'revoke', reason: 'x', expectedGeneration: 1 };
    const asRole = (role: string) =>
      db.su.query('UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2', [
        tenant,
        ids.carol,
        role,
      ]);
    for (const role of ['auditor', 'member']) {
      await asRole(role);
      await carol.get(base(pl.id, inst.id), h).expect(403);
      await carol.post(base(pl.id, inst.id), pairBody(), h).expect(403);
      await carol.get(peer, h).expect(403);
      await carol.post(`${peer}/tests`, test, h).expect(403);
      await carol.post(`${peer}/revocation`, rv, h).expect(403);
    }
    await asRole('auditor');
    await api.anon.get(base(pl.id, inst.id), h).expect(401);
    await api.anon.post(`${peer}/revocation`, rv, h).expect(401);
    // Another tenant finds nothing, with its own or this tenant's header.
    await bob.get(base(pl.id, inst.id), h).expect(404);
    await bob.get(base(pl.id, inst.id), bh).expect(404);
    await bob.get(peer, bh).expect(404);
    await bob.post(base(pl.id, inst.id), pairBody(), bh).expect(404);
    await bob.post(`${peer}/tests`, test, bh).expect(404);
    await bob.post(`${peer}/revocation`, rv, bh).expect(404);
    expect(await rows('gateway_mode_tests', inst.id)).toBe(0);
    expect(await revocations(c.peerId)).toBe(0);
    // A suspended admin reads and changes nothing; reinstated, they may again.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(base(pl.id, inst.id), h).expect(404);
    await dave.post(`${peer}/revocation`, rv, h).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.post(`${peer}/tests`, test, h).expect(201);
    // A stale generation changes nothing.
    await dave.post(`${peer}/revocation`, { ...rv, expectedGeneration: 2 }, h).expect(412);
    await dave.post(`${peer}/tests`, { ...test, generation: 2 }, h).expect(412);
    expect(await revocations(c.peerId)).toBe(0);
  });

  it('does not find a route under another pool, company or installation, and is strict', async () => {
    const a = await pool('mismatch-a');
    const b = await pool('mismatch-b');
    const { inst, token } = await online(a.token);
    const { inst: i2 } = await online(a.token);
    const { c } = await paired(a.id, inst, token);
    await alice.get(base(b.id, inst.id), h).expect(404);
    await alice.post(base(b.id, inst.id), pairBody(), h).expect(404);
    await alice.get(`${base(b.id, inst.id)}/${c.peerId}`, h).expect(404);
    await alice.get(`${base(a.id, i2.id)}/${c.peerId}`, h).expect(404);
    await alice
      .post(
        `${base(a.id, i2.id)}/${c.peerId}/revocation`,
        {
          kind: 'revoke',
          reason: 'x',
          expectedGeneration: 1,
        },
        h,
      )
      .expect(404);
    await alice.get(base(a.id, 'not-a-uuid'), h).expect(400);
    const other = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
        .expect(201)
    ).body.id as string;
    const g = await pool('mismatch-c', alice, h, other);
    await alice.post(base(g.id, inst.id), pairBody(), h).expect(404);
    // A secret of another company is not referenced.
    await alice.put(`/v1/companies/${other}/secrets/GLOBEX_KEY`, { value: 'g' }, h).expect(201);
    await alice
      .post(base(a.id, inst.id), pairBody({ credentialSecret: 'GLOBEX_KEY' }), h)
      .expect(400);
    for (const bad of [
      pairBody({ tenantId: tenant }),
      pairBody({ companyId: other }),
      pairBody({ credentialSecret: 'raw secret value' }),
      pairBody({ endpoint: 'wss://gw.example.com/../x' }),
    ]) {
      const r = await alice.post(base(a.id, inst.id), bad, h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    expect(await rows('gateway_peers', i2.id)).toBe(0);
  });

  it('claims and reports only with the challenged installation’s own credential', async () => {
    const pl = await pool('worker');
    const { inst, token } = await online(pl.token);
    const { inst: other, token: otherToken } = await online(pl.token);
    const c = GatewayPairingIssued.parse(
      (await alice.post(base(pl.id, inst.id), pairBody(), h).expect(201)).body,
    );
    // Another tenant's installation cannot claim this tenant's challenge.
    const bp = await pool(
      'foreign',
      bob,
      bh,
      (await seedPortfolio(bob, bh['X-Tenant-Id']!)).company,
    );
    const foreign = await online(bp.token);
    expect(
      (await w.claim(foreign.token, inst.id, claimBody(c.pairingText, PEER)).expect(409)).body.code,
    ).toBe('installation_mismatch');
    expect(
      (await w.claim(foreign.token, foreign.inst.id, claimBody(c.pairingText, PEER)).expect(409))
        .body.code,
    ).toBe('gateway_challenge_unknown');
    expect(
      (await w.claim(otherToken, inst.id, claimBody(c.pairingText, PEER)).expect(409)).body.code,
    ).toBe('installation_mismatch');
    await w.claim('not-a-token', inst.id, claimBody(c.pairingText, PEER)).expect(401);
    // The body never carries authority: extra keys are refused.
    await w
      .claim(token, inst.id, { ...claimBody(c.pairingText, PEER), tenantId: tenant })
      .expect(400);
    const cl = GatewayClaimed.parse(
      (await w.claim(token, inst.id, claimBody(c.pairingText, PEER)).expect(200)).body,
    );
    const at = {
      peerId: c.peerId,
      revision: 1,
      generation: 1,
      installationGeneration: cl.installationGeneration,
      outcome: 'connected',
      observedIdentity: PEER,
    };
    expect((await w.connection(otherToken, inst.id, at).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    expect((await w.connection(otherToken, other.id, at).expect(409)).body.code).toBe(
      'gateway_route_unknown',
    );
    expect((await w.connection(pl.token, inst.id, at).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    await w
      .connection(token, inst.id, {
        ...at,
        observedAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .expect(400);
    expect(await rows('gateway_connection_reports', inst.id)).toBe(0);
    await w.connection(token, inst.id, at).expect(200);
    expect(await rows('gateway_connection_reports', inst.id)).toBe(1);
  });

  it('admits only refused tests and never a claim or rewrite from the API role', async () => {
    const pl = await pool('rls');
    const { inst, token } = await online(pl.token);
    const { c } = await paired(pl.id, inst, token);
    const owner = { 'app.user_id': ids.alice!, 'app.tenant_id': tenant };
    const t = await asRuntime(owner, (x) =>
      x.query<{ n: string }>('SELECT count(*) AS n FROM gateway_peers WHERE id = $1', [c.peerId]),
    );
    expect(t.rows[0]!.n).toBe('1');
    for (const sql of [
      `INSERT INTO gateway_claims DEFAULT VALUES`,
      `INSERT INTO gateway_connection_reports DEFAULT VALUES`,
      `UPDATE gateway_claims SET peer_identity = '${sha('f')}'`,
      `UPDATE gateway_peers SET status = 'paired', revision = 9 WHERE id = '${c.peerId}'`,
      `DELETE FROM gateway_revocations`,
    ])
      expect(await asRuntime(owner, (x) => code(x.query(sql))), sql).toMatch(
        /^(42501|P0001|23514)$/,
      );
    // A passed test is refused by RLS even with every column right.
    const passed = await asRuntime(owner, (x) =>
      code(
        x.query(
          `INSERT INTO gateway_mode_tests (tenant_id, company_id, pool_id, installation_id, peer_id,
             revision, generation, installation_generation, peer_identity, transport, mode,
             autonomy, outcome, code, reason, checks, requested_by)
           SELECT g.tenant_id, g.company_id, g.pool_id, g.installation_id, g.id, 1, 1,
             c.installation_generation, c.peer_identity, 'wss', 'default', 'supervised', 'passed',
             'x', 'x', '[]', $2
             FROM gateway_peers g JOIN gateway_claims c ON c.peer_id = g.id WHERE g.id = $1`,
          [c.peerId, ids.alice],
        ),
      ),
    );
    expect(passed).toBe('42501');
    // A non-member sees nothing, and the fence answers nothing.
    const outsider = { 'app.user_id': ids.bob!, 'app.tenant_id': tenant };
    const seen = await asRuntime(outsider, (x) =>
      x.query<{ n: string }>(
        `SELECT (SELECT count(*) FROM gateway_peers) + (SELECT count(*) FROM gateway_challenges)
              + (SELECT count(*) FROM gateway_claims) AS n`,
      ),
    );
    expect(seen.rows[0]!.n).toBe('0');
    const fence = await asRuntime(outsider, (x) =>
      x.query<{ f: string | null }>('SELECT public.gateway_route_fence($1, 1, 1, 1) AS f', [
        c.peerId,
      ]),
    );
    expect(fence.rows[0]!.f).toBe('unknown');
  });
});
