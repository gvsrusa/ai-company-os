import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, MemberList, WorkerPoolIssued } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  POOL_ENV,
  inventoryReport,
  machines,
  sha,
  type Machine,
} from '../support/cli-inventory.js';
import { arrangeCertifiedTuple } from '../support/harness-certification.js';

/**
 * Cowork 12 / ADR-0229 — who may read harness certification, record an attempt and revoke a
 * certified tuple. Only active owners and admins of the installation's tenant; never members,
 * auditors, suspended admins, other tenants, or a mismatched pool/installation. An installation
 * revoked between the read and the attempt records nothing. The database admits no executed
 * outcome, no certification, no run pin and no rewrite from any login role, and the launch fence
 * answers nothing to a non-member. Real PostgreSQL (RLS) and Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let alice: ApiClient; // owner
let dave: ApiClient; // admin, suspended and reinstated below
let carol: ApiClient; // auditor (briefly a member below)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const view = (poolId: string, inst: string) =>
  `/v1/worker-pools/${poolId}/installations/${inst}/harness-certification`;
const attempts = (poolId: string, inst: string) => `${view(poolId, inst)}/attempts`;
const body = (o: Record<string, unknown> = {}) => ({
  probe: 'codex',
  mode: 'readOnly',
  binaryVersion: '0.172.0',
  executableSha256: sha('a'),
  ...o,
});
async function pool(name: string, who = alice, headers = h, company = p.company) {
  const issued = WorkerPoolIssued.parse(
    (await who.post(`/v1/companies/${company}/worker-pools`, { name }, headers).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}
async function reported(poolToken: string): Promise<Machine> {
  const inst = await m.install(poolToken);
  const token = await m.credential(inst);
  await m.heartbeat(token).expect(200);
  await m.report(token, inst.id, inventoryReport()).expect(200);
  return inst;
}
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((x) => x.userId === userId)!.version;
}
const attemptRows = async (inst: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        'SELECT count(*) AS n FROM harness_certification_attempts WHERE installation_id = $1',
        [inst],
      )
    ).rows[0]!.n,
  );
/** A transaction as `app_runtime` with the given session settings, always rolled back. */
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
  api = await startRustApi(db, { env: POOL_ENV });
  m = machines(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'harness-sec');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'harness-sec-other') };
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

describe('harness certification access (ADR-0229)', () => {
  it('admits only active owners and admins of the tenant', async () => {
    const pl = await pool('roles');
    const inst = await reported(pl.token);
    await alice.get(view(pl.id, inst.id), h).expect(200);
    await dave.get(view(pl.id, inst.id), h).expect(200);
    // An auditor, and the same person as a plain member, may do neither.
    const asMember = (role: string) =>
      db.su.query('UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2', [
        tenant,
        ids.carol,
        role,
      ]);
    for (const role of ['auditor', 'member']) {
      await asMember(role);
      await carol.get(view(pl.id, inst.id), h).expect(403);
      await carol.post(attempts(pl.id, inst.id), body(), h).expect(403);
    }
    await asMember('auditor');
    await api.anon.get(view(pl.id, inst.id), h).expect(401);
    await api.anon.post(attempts(pl.id, inst.id), body(), h).expect(401);
    await bob.get(view(pl.id, inst.id), h).expect(404);
    await bob.get(view(pl.id, inst.id), bh).expect(404);
    await bob.post(attempts(pl.id, inst.id), body(), bh).expect(404);
    expect(await attemptRows(inst.id)).toBe(0);
    await dave.post(attempts(pl.id, inst.id), body(), h).expect(201);
    // A suspended admin reads and records nothing; reinstated, they may again.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(view(pl.id, inst.id), h).expect(404);
    await dave.post(attempts(pl.id, inst.id), body(), h).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(view(pl.id, inst.id), h).expect(200);
    expect(await attemptRows(inst.id)).toBe(1);
  });

  it('does not find an installation under another pool, company or tenant', async () => {
    const a = await pool('mismatch-a');
    const b = await pool('mismatch-b');
    const ai = await reported(a.token);
    await alice.get(view(b.id, ai.id), h).expect(404);
    await alice.post(attempts(b.id, ai.id), body(), h).expect(404);
    await alice.get(view(a.id, '00000000-0000-4000-8000-000000000000'), h).expect(404);
    await alice.get(view(a.id, 'not-a-uuid'), h).expect(400);
    const other = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
        .expect(201)
    ).body.id as string;
    const c = await pool('mismatch-c', alice, h, other);
    await alice.get(view(c.id, ai.id), h).expect(404);
    await alice.post(attempts(c.id, ai.id), body(), h).expect(404);
    expect(await attemptRows(ai.id)).toBe(0);
    // Bodies are strict: unknown keys, another backend or mode, or an asserted outcome.
    for (const bad of [
      body({ outcome: 'passed' }),
      body({ probe: 'claude_code' }),
      body({ mode: 'fullAuto' }),
      body({ executableSha256: 'sha256:abc' }),
    ]) {
      const r = await alice.post(attempts(a.id, ai.id), bad, h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    expect(await attemptRows(ai.id)).toBe(0);
  });

  it('records nothing when the installation is revoked between the read and the attempt', async () => {
    const pl = await pool('revoked-between');
    const inst = await reported(pl.token);
    const before = (await alice.get(view(pl.id, inst.id), h).expect(200)).body;
    expect(before.backends.find((x: { probe: string }) => x.probe === 'codex').canAttempt).toBe(
      true,
    );
    await alice
      .post(
        `/v1/worker-pools/${pl.id}/installations/${inst.id}/revoke`,
        {},
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    await alice.post(attempts(pl.id, inst.id), body(), h).expect(412);
    expect(await attemptRows(inst.id)).toBe(0);
  });

  it('revokes only a tuple of the caller’s own tenant, as owner or admin', async () => {
    const pl = await pool('revoke');
    const inst = await reported(pl.token);
    const { tupleId } = await arrangeCertifiedTuple(db.su, {
      tenant,
      company: p.company,
      pool: pl.id,
      installation: inst.id,
      requestedBy: ids.alice!,
      version: '0.172.0',
      sha: sha('a'),
    });
    const revoke = `/v1/harness-tuples/${tupleId}/revocation`;
    await carol.post(revoke, { reason: 'x' }, h).expect(403);
    await api.anon.post(revoke, { reason: 'x' }, h).expect(401);
    await bob.post(revoke, { reason: 'x' }, bh).expect(404);
    await alice.post(revoke, { reason: '' }, h).expect(400);
    await alice.post(revoke, { reason: 'ok', extra: true }, h).expect(400);
    await alice
      .post(`/v1/harness-tuples/${crypto.randomUUID()}/revocation`, { reason: 'x' }, h)
      .expect(404);
    const n = await db.su.query('SELECT 1 FROM harness_tuple_revocations WHERE tuple_id = $1', [
      tupleId,
    ]);
    expect(n.rowCount).toBe(0);
    await dave.post(revoke, { reason: 'Admin revoked it' }, h).expect(200);
  });

  it('refuses executed outcomes, certifications, run pins and rewrites in the database', async () => {
    const pl = await pool('rls');
    const inst = await reported(pl.token);
    await alice.post(attempts(pl.id, inst.id), body(), h).expect(201);
    const { tupleId } = await arrangeCertifiedTuple(db.su, {
      tenant,
      company: p.company,
      pool: pl.id,
      installation: inst.id,
      requestedBy: ids.alice!,
      version: '0.172.0',
      sha: sha('a'),
    });
    const ctx = (user: string) => ({ 'app.user_id': user, 'app.tenant_id': tenant });
    const seen = (c: pg.Client) =>
      c
        .query(
          'SELECT count(*)::int AS n FROM harness_certification_attempts WHERE installation_id = $1',
          [inst.id],
        )
        .then((r) => r.rows[0].n);
    // Owner sees both attempts (refused + arranged passed); auditor and outsider none.
    expect(await asRuntime(ctx(ids.alice!), seen)).toBe(2);
    for (const who of ['carol', 'bob']) expect(await asRuntime(ctx(ids[who]!), seen)).toBe(0);
    // The API role records only refusals, as itself.
    const passed = `INSERT INTO harness_certification_attempts
      (tenant_id, company_id, pool_id, installation_id, probe, binary_version, executable_sha256,
       detection_report_id, adapter, adapter_version, protocol_version, transport, mode, runtime,
       mcp_config_digest, outcome, code, reason, checks, usage_disposition, input_tokens,
       output_tokens, exit_receipt, cleanup_receipt, requested_by, request_id)
      SELECT tenant_id, company_id, pool_id, installation_id, probe, binary_version,
             executable_sha256, detection_report_id, adapter, adapter_version, protocol_version,
             transport, mode, runtime, mcp_config_digest, 'passed', 'passed', 'forged', checks,
             'known', 1, 1, exit_receipt, cleanup_receipt, $1, gen_random_uuid()
        FROM harness_certification_attempts WHERE installation_id = $2 AND outcome = 'passed'`;
    expect(
      await code(asRuntime(ctx(ids.alice!), (c) => c.query(passed, [ids.alice, inst.id]))),
    ).toBe('42501');
    // A refusal attributed to someone else is refused too.
    const refusedAs = `INSERT INTO harness_certification_attempts
      (tenant_id, company_id, pool_id, installation_id, probe, binary_version, executable_sha256,
       detection_report_id, adapter, adapter_version, protocol_version, transport, mode, outcome,
       code, reason, checks, usage_disposition, requested_by, request_id)
      SELECT tenant_id, company_id, pool_id, installation_id, probe, binary_version,
             executable_sha256, detection_report_id, adapter, adapter_version, protocol_version,
             transport, mode, 'refused', 'runtime_unqualified', 'x', checks, 'none', $1,
             gen_random_uuid()
        FROM harness_certification_attempts WHERE installation_id = $2 AND outcome = 'refused'`;
    expect(
      await code(asRuntime(ctx(ids.alice!), (c) => c.query(refusedAs, [ids.dave, inst.id]))),
    ).toBe('42501');
    // No login role certifies a tuple, pins a run, or rewrites an attempt.
    expect(
      await code(
        asRuntime(ctx(ids.alice!), (c) =>
          c.query(
            `INSERT INTO harness_certified_tuples
               (tenant_id, company_id, pool_id, installation_id, probe, binary_version,
                executable_sha256, adapter, adapter_version, protocol_version, transport, mode,
                runtime, mcp_config_digest, attempt_id)
             SELECT tenant_id, company_id, pool_id, installation_id, probe, binary_version,
                    executable_sha256, adapter, adapter_version, protocol_version, transport,
                    mode, runtime, mcp_config_digest, id
               FROM harness_certification_attempts WHERE installation_id = $1 LIMIT 1`,
            [inst.id],
          ),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        asRuntime(ctx(ids.alice!), (c) =>
          c.query(
            `INSERT INTO run_harness_tuples (tenant_id, company_id, run_id, tuple_id)
             VALUES ($1, $2, gen_random_uuid(), $3)`,
            [tenant, p.company, tupleId],
          ),
        ),
      ),
    ).toBe('42501');
    for (const sql of [
      "UPDATE harness_certification_attempts SET outcome = 'passed'",
      'DELETE FROM harness_certification_attempts',
      'DELETE FROM harness_tuple_revocations',
    ])
      expect(await code(asRuntime(ctx(ids.alice!), (c) => c.query(sql)))).toBe('42501');
    // A tuple is certified only from a passed attempt that it repeats exactly (even for the owner).
    expect(
      await code(
        db.su.query(
          `INSERT INTO harness_certified_tuples
             (tenant_id, company_id, pool_id, installation_id, probe, binary_version,
              executable_sha256, adapter, adapter_version, protocol_version, transport, mode,
              runtime, mcp_config_digest, attempt_id)
           SELECT tenant_id, company_id, pool_id, installation_id, probe, binary_version,
                  executable_sha256, adapter, adapter_version, protocol_version, transport, mode,
                  'runc', $2, id
             FROM harness_certification_attempts WHERE installation_id = $1 AND outcome = 'refused'`,
          [inst.id, `sha256:${'d'.repeat(64)}`],
        ),
      ),
    ).toBe('23514');
    // The launch fence says nothing to someone who is not an active member of the tenant.
    const fence = (user: string) =>
      asRuntime(ctx(user), (c) =>
        c
          .query<{ r: string | null }>('SELECT public.harness_tuple_fence($1) AS r', [tupleId])
          .then((r) => r.rows[0]!.r),
      );
    expect(await fence(ids.carol!)).toBeNull();
    expect(await fence(ids.bob!)).toBe('unknown');
    expect(
      await asRuntime({ 'app.user_id': ids.bob!, 'app.tenant_id': bh['X-Tenant-Id']! }, (c) =>
        c
          .query<{ r: string | null }>('SELECT public.harness_tuple_fence($1) AS r', [tupleId])
          .then((r) => r.rows[0]!.r),
      ),
    ).toBe('unknown');
    // The worker role has no access at all.
    const w = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await w.connect();
    try {
      expect(await code(w.query('SELECT * FROM harness_certification_attempts'))).toBe('42501');
      expect(await code(w.query('SELECT public.harness_tuple_fence(gen_random_uuid())'))).toBe(
        '42501',
      );
    } finally {
      await w.end();
    }
  });
});
