import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AcpRegistration, InvitationCreated, MemberList, WorkerPoolIssued } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, machines, sha, type Machine } from '../support/cli-inventory.js';
import { acpWorker } from '../support/acp-registration.js';

/**
 * Cowork 12b / ADR-0236 — who may register, repair, test and revoke a custom ACP agent, and who
 * may resolve its executable. Only active owners and admins of the installation's tenant; never
 * members, auditors, suspended admins, other tenants, or a mismatched pool/installation. Only
 * the installation's own credential resolves its registrations (never the shared pool token or
 * another installation). The database admits no executed handshake, certification, run pin or
 * rewrite from any login role, and the launch fence answers nothing to a non-member. Real
 * PostgreSQL (RLS) and Keycloak tokens.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let w: ReturnType<typeof acpWorker>;
let alice: ApiClient; // owner
let dave: ApiClient; // admin, suspended and reinstated below
let carol: ApiClient; // auditor (briefly a member below)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const base = (poolId: string, inst: string) =>
  `/v1/worker-pools/${poolId}/installations/${inst}/acp-registrations`;
const reg = (id: string) => `/v1/acp-registrations/${id}`;
const body = (o: Record<string, unknown> = {}) => ({
  name: 'Acme agent',
  executablePath: '/opt/agents/acme-acp',
  arguments: ['--acp'],
  transport: 'stdio',
  credentialReferences: [{ env: 'ACME_API_KEY', secret: 'ACME_KEY' }],
  ...o,
});
const repair = (expectedRevision: number, args: string[]) => {
  const rest: Record<string, unknown> = { ...body({ arguments: args }) };
  delete rest.name;
  return { expectedRevision, ...rest };
};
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
  w = acpWorker(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'acp-sec');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'acp-sec-other') };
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
  await alice.put(`/v1/companies/${p.company}/secrets/ACME_KEY`, { value: 'k-1' }, h).expect(201);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('ACP registration access (ADR-0236)', () => {
  it('admits only active owners and admins of the tenant', async () => {
    const pl = await pool('roles');
    const { inst } = await online(pl.token);
    const r = AcpRegistration.parse(
      (await alice.post(base(pl.id, inst.id), body(), h).expect(201)).body,
    );
    await dave.get(base(pl.id, inst.id), h).expect(200);
    const asRole = (role: string) =>
      db.su.query('UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2', [
        tenant,
        ids.carol,
        role,
      ]);
    for (const role of ['auditor', 'member']) {
      await asRole(role);
      await carol.get(base(pl.id, inst.id), h).expect(403);
      await carol.post(base(pl.id, inst.id), body(), h).expect(403);
      await carol.post(`${base(pl.id, inst.id)}/preview`, { registrationId: null }, h).expect(403);
      await carol.post(`${reg(r.id)}/revisions`, repair(1, []), h).expect(403);
      await carol
        .post(`${reg(r.id)}/handshake-attempts`, { revision: 1, executableSha256: null }, h)
        .expect(403);
      await carol.post(`${reg(r.id)}/revocation`, { reason: 'x' }, h).expect(403);
    }
    await asRole('auditor');
    await api.anon.get(base(pl.id, inst.id), h).expect(401);
    await api.anon.post(base(pl.id, inst.id), body(), h).expect(401);
    await api.anon.post(`${reg(r.id)}/revocation`, { reason: 'x' }, h).expect(401);
    // Another tenant finds nothing, with its own or this tenant's header.
    await bob.get(base(pl.id, inst.id), h).expect(404);
    await bob.get(base(pl.id, inst.id), bh).expect(404);
    await bob.post(base(pl.id, inst.id), body(), bh).expect(404);
    await bob.post(`${reg(r.id)}/revisions`, repair(1, []), bh).expect(404);
    await bob
      .post(`${reg(r.id)}/handshake-attempts`, { revision: 1, executableSha256: null }, bh)
      .expect(404);
    await bob.post(`${reg(r.id)}/revocation`, { reason: 'x' }, bh).expect(404);
    expect(await rows('acp_registrations', inst.id)).toBe(1);
    expect(await rows('acp_handshake_attempts', inst.id)).toBe(0);
    // A suspended admin reads and records nothing; reinstated, they may again.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(base(pl.id, inst.id), h).expect(404);
    await dave
      .post(`${reg(r.id)}/handshake-attempts`, { revision: 1, executableSha256: null }, h)
      .expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave
      .post(`${reg(r.id)}/handshake-attempts`, { revision: 1, executableSha256: null }, h)
      .expect(201);
  });

  it('does not find an installation under another pool or company, and is strict', async () => {
    const a = await pool('mismatch-a');
    const b = await pool('mismatch-b');
    const { inst } = await online(a.token);
    await alice.get(base(b.id, inst.id), h).expect(404);
    await alice.post(base(b.id, inst.id), body(), h).expect(404);
    await alice.get(base(a.id, 'not-a-uuid'), h).expect(400);
    const other = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
        .expect(201)
    ).body.id as string;
    const c = await pool('mismatch-c', alice, h, other);
    await alice.post(base(c.id, inst.id), body(), h).expect(404);
    // A secret of another company is not referenced (the installation's company only).
    await alice.put(`/v1/companies/${other}/secrets/GLOBEX_KEY`, { value: 'g' }, h).expect(201);
    await alice
      .post(
        base(a.id, inst.id),
        body({ credentialReferences: [{ env: 'K', secret: 'GLOBEX_KEY' }] }),
        h,
      )
      .expect(400);
    // A registration of another installation is not previewed as a repair under this one.
    const { inst: i2 } = await online(a.token);
    const r2 = AcpRegistration.parse(
      (await alice.post(base(a.id, i2.id), body(), h).expect(201)).body,
    );
    const inv: Record<string, unknown> = { ...body() };
    delete inv.name;
    await alice
      .post(`${base(a.id, inst.id)}/preview`, { registrationId: r2.id, ...inv }, h)
      .expect(404);
    for (const bad of [
      { revision: 1, executableSha256: null, outcome: 'handshaken' },
      { revision: 0, executableSha256: null },
      { revision: 1, executableSha256: 'sha256:abc' },
      { revision: 1 },
    ]) {
      const r = await alice.post(`${reg(r2.id)}/handshake-attempts`, bad, h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    expect(await rows('acp_registrations', inst.id)).toBe(0);
    expect(await rows('acp_handshake_attempts', i2.id)).toBe(0);
  });

  it('resolves only with the installation’s own credential', async () => {
    const pl = await pool('worker');
    const { inst, token } = await online(pl.token);
    const { inst: other, token: otherToken } = await online(pl.token);
    const r = AcpRegistration.parse(
      (await alice.post(base(pl.id, inst.id), body(), h).expect(201)).body,
    );
    const res = {
      registrationId: r.id,
      revision: 1,
      status: 'resolved',
      executableSha256: sha('a'),
    };
    await w.list(null, inst.id).expect(401);
    await w.resolve(null, inst.id, res).expect(401);
    // The shared pool token and another installation's credential resolve nothing.
    expect((await w.list(pl.token, inst.id).expect(409)).body.code).toBe('installation_mismatch');
    expect((await w.resolve(pl.token, inst.id, res).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    expect((await w.resolve(otherToken, inst.id, res).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    // Another installation does not resolve this installation's registration under its own ID.
    expect((await w.resolve(otherToken, other.id, res).expect(409)).body.code).toBe(
      'acp_resolution_stale',
    );
    expect((await w.list(otherToken, other.id).expect(200)).body.registrations).toEqual([]);
    for (const bad of [
      { ...res, executableSha256: null },
      { ...res, status: 'missing' },
      { ...res, status: 'executed' },
      { ...res, observedAt: new Date(Date.now() + 3_600_000).toISOString() },
      { ...res, path: '/etc/passwd' },
    ])
      await w.resolve(token, inst.id, bad).expect(400);
    expect(await rows('acp_executable_resolutions', inst.id)).toBe(0);
    // A revoked installation's credential stops working.
    await alice
      .post(
        `/v1/worker-pools/${pl.id}/installations/${inst.id}/revoke`,
        {},
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    await w.resolve(token, inst.id, res).expect(401);
  });

  it('refuses executed outcomes, certifications, run pins and rewrites in the database', async () => {
    const pl = await pool('rls');
    const { inst } = await online(pl.token);
    const r = AcpRegistration.parse(
      (await alice.post(base(pl.id, inst.id), body(), h).expect(201)).body,
    );
    await alice
      .post(`${reg(r.id)}/handshake-attempts`, { revision: 1, executableSha256: null }, h)
      .expect(201);
    const owner = { 'app.user_id': ids.alice!, 'app.tenant_id': tenant };
    // An executed outcome is refused even to the owner's runtime role.
    expect(
      await asRuntime(owner, (c) =>
        code(
          c.query(
            `INSERT INTO acp_handshake_attempts
               (tenant_id, company_id, pool_id, installation_id, registration_id, revision,
                invocation_digest, adapter, adapter_version, protocol_version, transport, outcome,
                code, reason, checks, runtime, exit_receipt, requested_by, request_id)
             SELECT tenant_id, company_id, pool_id, installation_id, registration_id, revision,
                    invocation_digest, adapter, adapter_version, protocol_version, transport,
                    'timedOut', code, reason, checks, 'runc', '{}'::jsonb, requested_by,
                    gen_random_uuid()
               FROM acp_handshake_attempts WHERE registration_id = $1`,
            [r.id],
          ),
        ),
      ),
    ).toBe('42501');
    for (const sql of [
      'UPDATE acp_handshake_attempts SET reason = $2 WHERE registration_id = $1',
      'DELETE FROM acp_handshake_attempts WHERE registration_id = $1',
      'UPDATE acp_registration_revisions SET executable_path = $2 WHERE registration_id = $1',
      'DELETE FROM acp_registrations WHERE id = $1',
    ])
      expect(
        await asRuntime(owner, (c) =>
          code(c.query(sql, sql.includes('$2') ? [r.id, '/bin/sh'] : [r.id])),
        ),
      ).toMatch(/^(42501|23514|P0001)$/);
    // Only a +1 revision bump is accepted, and only with its revision row.
    expect(
      await asRuntime(owner, (c) =>
        code(c.query('UPDATE acp_registrations SET revision = 5 WHERE id = $1', [r.id])),
      ),
    ).toBe('23514');
    expect(
      await asRuntime(owner, (c) =>
        code(c.query('UPDATE acp_registrations SET name = $2 WHERE id = $1', [r.id, 'Renamed'])),
      ),
    ).toBe('42501');
    // No login role may certify a mode, resolve as the installation, or pin a run.
    for (const table of ['acp_mode_certifications', 'acp_executable_resolutions', 'run_acp_modes'])
      expect(
        await asRuntime(owner, (c) => code(c.query(`INSERT INTO ${table} DEFAULT VALUES`))),
      ).toBe('42501');
    // The fence answers nothing to a non-member, and an auditor reads no registration.
    expect(
      await asRuntime(
        { 'app.user_id': ids.bob!, 'app.tenant_id': tenant },
        async (c) =>
          (
            await c.query<{ r: string }>(
              "SELECT public.acp_mode_fence(gen_random_uuid(), 1, 'x') AS r",
            )
          ).rows[0]!.r,
      ),
    ).toBe('unknown');
    expect(
      await asRuntime(
        { 'app.user_id': ids.carol!, 'app.tenant_id': tenant },
        async (c) => (await c.query('SELECT 1 FROM acp_registrations')).rowCount,
      ),
    ).toBe(0);
  });
});
